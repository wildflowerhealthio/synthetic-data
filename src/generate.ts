import { IdentifierAndReference, type ReferenceType } from '@wildflowerhealthio/fhir-r4/data-types'
import {
  type FhirResource,
  hasId,
  Observation,
  withSubject,
} from '@wildflowerhealthio/fhir-r4/resources'
import { harImporter } from '@wildflowerhealthio/har-importer-core'
import { fileSetRecordsOf, type FileSet } from '@wildflowerhealthio/importer-core/domain'
import { importFileSetRecordsWithSuggestions } from '@wildflowerhealthio/importer-core/import-with-suggestions'
import {
  fileSetsOf,
  FindCandidates,
  FindExternalReferenceTargets,
} from '@wildflowerhealthio/importer-core/planning'
import {
  DecodedFileSet,
  DecodeFunction,
  PickedFile,
} from '@wildflowerhealthio/importer-fundamentals'
import {
  lifeLabsPdfImporter,
  makeLifeLabsPdfSettings,
} from '@wildflowerhealthio/lifelabs-pdf-importer-core'
import { decodedReportsOf } from '@wildflowerhealthio/lifelabs-pdf-importer-core/synthesis'
import type { Snapshot } from '@wildflowerhealthio/synthetic-data-core-js'
import { DicomImage } from '@wildflowerhealthio/synthetic-data-dicom'
import {
  PebbleObservations,
  PebbleWatch,
} from '@wildflowerhealthio/synthetic-data-fhir-sync-pebble'
import {
  type Person,
  type Story,
  StoryDay,
} from '@wildflowerhealthio/synthetic-data-fundamentals/story'
import { LifeLabs } from '@wildflowerhealthio/synthetic-data-lifelabs'
import type { LabRequisition } from '@wildflowerhealthio/synthetic-data-lifelabs/story'
import { RexallHar } from '@wildflowerhealthio/synthetic-data-rexall-be-well'
import { ShoppersHar } from '@wildflowerhealthio/synthetic-data-shoppers-drugmart'
import { Array as Arr, type DateTime, Effect, Either, Schema } from 'effect'

import {
  AS_OF,
  beauLabRequisition,
  CHEST_X_RAY_FILE_NAME,
  fernLabRequisition,
  introductions,
  lifeLabsToronto,
  shoppersAccounts,
  tyraLabRequisition,
  tyraPhysiology,
  warrenChestXRay,
  warrenLabRequisition,
  warrenRexallAccount,
  warrenStory,
} from './family/index.ts'

/**
 * The Ashford family rendered: for each person, the FHIR resources the real
 * importers make of their records — the pharmacy HAR through the HAR
 * importer, the lab reports through the LifeLabs importer, Tyra's watch
 * through FHIR Sync for Pebble's builders, Warren's X-ray through the DICOM
 * importer — and the static files those resources came from.
 *
 * @remarks
 * Pure apart from its input: the caller reads the TCIA source image
 * (`sources.ts`) and passes its bytes in, and the result is the same for the
 * same bytes and as-of date. Writing it out as a data set is the emit step's
 * (`scripts/emit.ts`).
 *
 * **Pharmacy.** Each HAR is rendered by its source's `synthetic-data-*`
 * generator, decoded by `har-importer-core` and imported by `importer-core`
 * with every suggestion taken onto a server that holds nothing, source-file
 * `DocumentReference` included. A decode can list one resource
 * twice — the Shoppers status feed and history feed both write each
 * dispense — and the app submits every entry as a `PUT`, so the one kept is
 * the last, as the server stores it.
 *
 * **Shoppers.** Tyra, Beau and Fern each hold a Shoppers account that
 * manages them alone, so each account's HAR imports as one person's: their
 * Patient, their prescriptions and every fill, the history feed's included,
 * filed on that Patient.
 */

/** A file the data set publishes as it is, beside the resources made from it. */
interface StaticFile {
  /** Where it is published, relative to the data set's root (`har/…`, `dicom/…`). */
  readonly path: string
  readonly mediaType: string
  readonly bytes: Uint8Array
}

/** Where a person's resources came from. */
type Source = 'pharmacy' | 'labs' | 'pebble' | 'imaging'

/** One person's slice of the data set. */
interface PersonRecords {
  readonly person: Person.Person
  /** The Patient every one of their results is filed on: the one their pharmacy import makes. */
  readonly pharmacyPatient: ReferenceType
  /** Each source's resources, in the order it produced them; a shared resource appears under every person it belongs to. */
  readonly resources: Readonly<Record<Source, readonly FhirResource[]>>
  readonly files: readonly StaticFile[]
}

/** The whole family, eldest first. */
interface Family {
  /** The as-of date every story is dated from, as an ISO calendar date. */
  readonly asOf: string
  readonly people: readonly PersonRecords[]
}

/** The bytes the generator reads from `sources/`. */
interface Sources {
  /** The de-identified TCIA chest radiograph Warren's X-ray is re-identified from. */
  readonly chestXRay: Uint8Array
}

class GenerateError extends Schema.TaggedError<GenerateError>()('GenerateError', {
  step: Schema.String,
  cause: Schema.Defect,
}) {
  override get message(): string {
    return `${this.step}: ${String(this.cause)}`
  }
}

const HAR_MEDIA_TYPE = 'application/json'
const DICOM_MEDIA_TYPE = 'application/dicom'

const textEncoder = new TextEncoder()

/** `Type/id` of a resource: the key the server stores it under. */
const keyOf = (resource: FhirResource): string => `${resource.resourceType}/${resource.id ?? ''}`

/** The id of the Patient `patient` refers to (`Patient/<id>`). */
const patientIdOf = (patient: ReferenceType): string =>
  (patient.reference ?? '').replace(/^Patient\//, '')

/** The resources in order, keeping each `Type/id`'s last occurrence where its first stood. */
const lastWriteWins = (resources: readonly FhirResource[]): readonly FhirResource[] => {
  const last = new Map(resources.map((resource) => [keyOf(resource), resource]))
  const seen = new Set<string>()
  return resources.flatMap((resource) => {
    const key = keyOf(resource)
    if (seen.has(key)) return []
    seen.add(key)
    const kept = last.get(key)
    return kept === undefined ? [] : [kept]
  })
}

/** What the import of `fileSets` writes onto a server that holds nothing, with every suggestion taken. */
const importFileSets = (
  fileSets: readonly FileSet.Type[]
): Effect.Effect<readonly FhirResource[], unknown> =>
  Effect.gen(function* () {
    const unreadable = fileSets.find((fileSet) => fileSet._tag === 'Unreadable')
    if (unreadable !== undefined) return yield* Effect.fail(unreadable.error)
    const { resources } = yield* importFileSetRecordsWithSuggestions(
      fileSetRecordsOf({ fileSets }),
      FindCandidates.nothingFound,
      FindExternalReferenceTargets.nothingFound
    )
    return resources
  })

/** A HAR's text through the HAR importer: every resource, source file included, last write kept. */
const importHar = (
  fileName: string,
  har: string
): Effect.Effect<readonly FhirResource[], GenerateError> =>
  Effect.gen(function* () {
    const pickedFile = yield* PickedFile.precomputeContentHash({
      id: `0:${fileName}`,
      fileName,
      bytes: textEncoder.encode(har),
    })
    const decoded = yield* harImporter.decode([pickedFile], null)
    const [unreadable] = decoded.unreadableFiles
    if (unreadable !== undefined) return yield* Effect.fail(unreadable.error)
    return lastWriteWins(yield* importFileSets(yield* fileSetsOf(harImporter, null, decoded)))
  }).pipe(Effect.mapError((cause) => new GenerateError({ step: `import ${fileName}`, cause })))

/** The one Patient a pharmacy import makes, which everything of theirs is filed on, named by the pharmacy's identifier too. */
const pharmacyPatientOf = (
  pharmacy: readonly FhirResource[],
  person: Person.Person
): Effect.Effect<ReferenceType, GenerateError> => {
  const [patient, ...others] = pharmacy
    .filter(hasId)
    .filter((resource) => resource.resourceType === 'Patient')
  return patient === undefined || others.length > 0
    ? Effect.fail(
        new GenerateError({
          step: `find ${person.key}'s pharmacy Patient`,
          cause: `the import made ${patient === undefined ? 'no' : others.length + 1} Patients`,
        })
      )
    : Effect.succeed({
        ...IdentifierAndReference.referenceTo(patient),
        type: 'Patient',
        identifier: patient.identifier[0] ?? null,
      })
}

/** `resource` naming no source file, with no `meta` at all when that is all it held. */
const withoutMetaSource = (resource: FhirResource): FhirResource => {
  if (resource.meta === null) return resource
  const { source: _source, ...rest } = resource.meta
  const holdsMore = Object.values(rest).some((value) =>
    Array.isArray(value) ? value.length > 0 : value !== null
  )
  return { ...resource, meta: holdsMore ? { ...rest, source: null } : null }
}

/**
 * The lab reports as the LifeLabs import makes them, on the pharmacy Patient.
 * They are never printed to a PDF, so nothing published names one: the source
 * file the import makes is left out, and so is each `meta.source` naming it.
 */
const labsOf = (
  asOf: DateTime.Utc,
  story: Story.Story,
  requisition: LabRequisition.LabRequisition,
  pharmacyPatient: ReferenceType
): Effect.Effect<readonly FhirResource[], GenerateError> =>
  Effect.gen(function* () {
    const reports = yield* LifeLabs.reportsOf(asOf, story, lifeLabsToronto, requisition)
    const settings = makeLifeLabsPdfSettings({
      timeZone: lifeLabsToronto.timeZone,
      healthCardProvince: LifeLabs.HEALTH_CARD_PROVINCE,
    })
    const pickedFile = yield* PickedFile.precomputeContentHash({
      id: '0:reports',
      fileName: `${story.person.key}-lifelabs.pdf`,
      bytes: new Uint8Array(),
    })
    const decode = DecodeFunction.make({
      format: lifeLabsPdfImporter.format,
      decodeFileSet: (pickedFiles) =>
        Effect.map(decodedReportsOf(reports, settings), (decoded) => ({
          pickedFiles: Arr.map(pickedFiles, DecodedFileSet.unidentified),
          ...decoded,
        })),
    })
    const fileSets = yield* fileSetsOf(
      lifeLabsPdfImporter,
      settings,
      yield* decode([pickedFile], settings)
    )
    return (yield* importFileSets(fileSets))
      .filter(
        ({ resourceType }) => resourceType !== 'Patient' && resourceType !== 'DocumentReference'
      )
      .map(withSubject(pharmacyPatient))
      .map(withoutMetaSource)
  }).pipe(
    Effect.mapError((cause) => new GenerateError({ step: `labs for ${story.person.key}`, cause }))
  )

const decodeObservation = Schema.decodeUnknown(Observation.Schema)

/** Tyra's 28 days of watch data, as FHIR Sync for Pebble writes them, on her Shoppers Patient. */
const pebbleOf = (
  asOf: DateTime.Utc,
  pharmacyPatient: ReferenceType
): Effect.Effect<readonly FhirResource[], GenerateError> =>
  Effect.forEach(
    PebbleObservations.render(
      asOf,
      PebbleWatch.watchOf(['tyra']),
      patientIdOf(pharmacyPatient),
      tyraPhysiology
    ),
    (observation) => decodeObservation(observation)
  ).pipe(Effect.mapError((cause) => new GenerateError({ step: "Tyra's Pebble", cause })))

/** Warren's chest X-ray, re-identified and read through the DICOM importer onto his Rexall Patient. */
const chestXRayOf = (
  asOf: DateTime.Utc,
  source: Uint8Array,
  pharmacyPatient: ReferenceType
): Effect.Effect<
  { readonly resources: readonly FhirResource[]; readonly file: StaticFile },
  GenerateError
> =>
  Effect.gen(function* () {
    const bytes = yield* Either.mapLeft(
      DicomImage.reidentify(asOf, source, warrenChestXRay),
      (cause) => new GenerateError({ step: "re-identify Warren's X-ray", cause })
    )
    const resources = yield* DicomImage.importWithSubject(
      bytes,
      CHEST_X_RAY_FILE_NAME,
      pharmacyPatient
    ).pipe(Effect.mapError((cause) => new GenerateError({ step: "import Warren's X-ray", cause })))
    return {
      resources,
      file: { path: `dicom/${CHEST_X_RAY_FILE_NAME}`, mediaType: DICOM_MEDIA_TYPE, bytes },
    }
  })

const NO_RESOURCES: Readonly<Record<Source, readonly FhirResource[]>> = {
  pharmacy: [],
  labs: [],
  pebble: [],
  imaging: [],
}

/**
 * The family, rendered and imported.
 *
 * @param sources - The bytes read from `sources/`
 * @param asOf - The as-of date; the family's own (`AS_OF`) unless a test moves it
 */
const generate = (
  sources: Sources,
  asOf: DateTime.Utc = AS_OF
): Effect.Effect<Family, GenerateError> =>
  Effect.gen(function* () {
    // Warren: Rexall, labs, the chest X-ray.
    const rexallFileName = 'warren-ashford-rexall.har'
    const rexallHar = yield* RexallHar.render(asOf, warrenStory, warrenRexallAccount).pipe(
      Effect.mapError((cause) => new GenerateError({ step: `render ${rexallFileName}`, cause }))
    )
    const rexall = yield* importHar(rexallFileName, rexallHar)
    const warrenPatient = yield* pharmacyPatientOf(rexall, warrenStory.person)
    const chestXRay = yield* chestXRayOf(asOf, sources.chestXRay, warrenPatient)
    const warren: PersonRecords = {
      person: warrenStory.person,
      pharmacyPatient: warrenPatient,
      resources: {
        ...NO_RESOURCES,
        pharmacy: rexall,
        labs: yield* labsOf(asOf, warrenStory, warrenLabRequisition, warrenPatient),
        imaging: chestXRay.resources,
      },
      files: [
        {
          path: `har/${rexallFileName}`,
          mediaType: HAR_MEDIA_TYPE,
          bytes: textEncoder.encode(rexallHar),
        },
        chestXRay.file,
      ],
    }

    // Tyra, Beau and Fern: a Shoppers account HAR each, and labs; Tyra's Pebble.
    const requisitions = new Map([
      ['tyra', tyraLabRequisition],
      ['beau', beauLabRequisition],
      ['fern', fernLabRequisition],
    ])
    const shoppersPeople = yield* Effect.forEach(shoppersAccounts, (account) =>
      Effect.gen(function* () {
        const [patient] = account.patients
        const { story } = patient
        const { person } = story
        const requisition = requisitions.get(person.key)
        if (requisition === undefined) {
          return yield* new GenerateError({
            step: `labs for ${person.key}`,
            cause: 'no lab requisition',
          })
        }
        const fileName = `${person.givenName}-${person.familyName}-shoppers.har`.toLowerCase()
        const har = yield* ShoppersHar.render(asOf, account).pipe(
          Effect.mapError((cause) => new GenerateError({ step: `render ${fileName}`, cause }))
        )
        const pharmacy = yield* importHar(fileName, har)
        const pharmacyPatient = yield* pharmacyPatientOf(pharmacy, person)
        const records: PersonRecords = {
          person,
          pharmacyPatient,
          resources: {
            ...NO_RESOURCES,
            pharmacy,
            labs: yield* labsOf(asOf, story, requisition, pharmacyPatient),
            pebble: person.key === 'tyra' ? yield* pebbleOf(asOf, pharmacyPatient) : [],
          },
          files: [
            { path: `har/${fileName}`, mediaType: HAR_MEDIA_TYPE, bytes: textEncoder.encode(har) },
          ],
        }
        return records
      })
    )

    return { asOf: StoryDay.toIsoDate(asOf, 0), people: [warren, ...shoppersPeople] }
  })

/** Each `Type/id` that more than one person's records hold. */
const sharedKeysOf = (people: readonly PersonRecords[]): ReadonlySet<string> => {
  const seen = new Set<string>()
  const shared = new Set<string>()
  for (const { resources } of people) {
    for (const key of new Set(Object.values(resources).flat().map(keyOf))) {
      if (seen.has(key)) shared.add(key)
      seen.add(key)
    }
  }
  return shared
}

/**
 * The family as `Snapshot.assemble` takes it: each person's introduction and
 * every resource of theirs, pharmacy first.
 *
 * @remarks
 * A resource two people share names no source file. Each one's pharmacy import
 * makes the prescriber they have in common, naming its own HAR, and a snapshot
 * holds one copy of a resource.
 */
const snapshotMembersOf = (family: Family): readonly Snapshot.MemberRecords[] => {
  const sharedKeys = sharedKeysOf(family.people)
  return family.people.map((records) => {
    const member = introductions.find((introduction) => introduction.key === records.person.key)
    if (member === undefined) throw new Error(`no introduction for ${records.person.key}`)
    const { pharmacy, labs, pebble, imaging } = records.resources
    return {
      member,
      resources: [...pharmacy, ...labs, ...pebble, ...imaging].map((resource) =>
        sharedKeys.has(keyOf(resource)) ? withoutMetaSource(resource) : resource
      ),
    }
  })
}

export { generate, GenerateError, lastWriteWins, snapshotMembersOf }
export type { Family, PersonRecords, Source, Sources, StaticFile }
