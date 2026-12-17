# Signing Android releases on GitHub Actions

A portable playbook for building a release APK or AAB on a GitHub-hosted runner, signing it with a
key that never enters the repository, and leaving the signing identity ready for the post-quantum
transition. It names no product: every app-specific value is a placeholder, so it can be applied to
an app this document has never seen.

Verified against the sources listed at the end, current at 2026-12-17. Anything marked **verify**
changes with tool releases and must be re-checked against the build-tools you actually pin.

## Placeholders used below

| Placeholder | Meaning |
|---|---|
| `<APP>` | short app slug, upper snake case when used in a secret name (`MAILBOX`, `NOTES`) |
| `<module>` | Gradle module that produces the app, usually `app` |
| `<PACKAGE>` | application ID |
| `<build-tools>` | the Build Tools version pinned in the workflow |
| `<alias>` | keystore alias of the signing key, conventionally `release` or `upload` |

## 1. Decide the distribution channel first

The channel decides who holds the key that matters, and therefore what CI has to do.

| Channel | Artifact | Who signs the installed app | Key CI must hold | Post-quantum story |
|---|---|---|---|---|
| Google Play | `.aab` | Play, with the app signing key it holds | upload key only | new apps are enrolled in quantum-ready hybrid signing by default |
| Self-distributed (Releases, F-Droid, sideload, MDM) | `.apk` | you | app signing key, plus its rotation lineage | you may add a v3.2 hybrid block yourself |
| Both | `.aab` + `.apk` | Play, and you | upload key, and your own app signing key | Play covers the AAB path; v3.2 covers the APK path |

Two consequences that shape everything else:

- **An AAB is JAR-signed; `apksigner` cannot sign it.** Play requires the upload key on the bundle,
  and JAR signing has one signer and no v2, v3 or v3.2 block. Sign bundles with Gradle's
  `signingConfigs` or `jarsigner`. A v3.2 hybrid block is impossible in an AAB, which is why Play's
  quantum-ready enrolment happens on Google's side.
- **Only the APK path puts signature decisions in your CI.** So only the APK path needs the
  `apksigner` steps, the digest assertion, and the hybrid-signing work in section 9.

## 2. Key material

Generate every key once, offline, and keep the only copies in an offline backup plus the GitHub
secrets described in section 4. Keys are cheap to make and impossible to replace: Android accepts an
update only when it is signed by the same key or by a successor in that app's signing lineage.

| Key | Algorithm | Why | Constraints |
|---|---|---|---|
| Play upload key | **RSA 2048 or stronger** | Play documents the upload key as RSA 2048+; an EC upload key can be rejected | Ed25519 and EC do not belong here even though `apksigner` would accept them |
| Self-managed app signing key, new | EC P-384 (`secp384r1`) or RSA-4096 | neither is on the P-256 deprecation path Google is walking for CA keys | Play accepts only RSA 2048+ for a custom app signing key, so pick RSA-4096 if the key might ever be handed to Play; Android itself is happy with EC P-384 |
| Hybrid v3.2 classical key | EC P-384 or RSA-4096, **new material** | v3.2 forbids reusing an existing key inside a hybrid block | see section 9 |
| Hybrid v3.2 PQC key | **ML-DSA-65** (ML-DSA-87 also supported) | the only PQC algorithms v3.2 verifies today | needs JDK 24+ `keytool` and Build Tools that emit v3.2 |

Two hard requirements on validity, both easy to get wrong:

- **Valid past 2033-10-22.** Google Play requires the signing certificate's validity to end after
  that date. `-validity 10000` (about 27 years) is the conventional answer.
- **Longer than the app's expected life.** Google recommends 25+ years. Do not treat this key like
  an HTTPS certificate that renews annually; a renewal is a key rotation (section 10), not a
  reissue.

Also: `storetype PKCS12`, not `JKS`, which is legacy; and one key per app, never shared across apps
you ship, because signature-level permissions and app data sharing key off the certificate.

## 3. Generating and inspecting the keys

Run these on a trusted machine, not in CI, and let `keytool` prompt for passwords rather than
putting them in shell history.

```bash
# App signing key for APKs you distribute yourself.
keytool -genkeypair \
  -keystore release.p12 -storetype PKCS12 -alias release \
  -keyalg EC -groupname secp384r1 -sigalg SHA384withECDSA \
  -validity 10000 \
  -dname "CN=<APP> release signing, O=<owner>"

# Play upload key: RSA, 4096 here so a later Play transfer needs no re-key.
keytool -genkeypair \
  -keystore upload.p12 -storetype PKCS12 -alias upload \
  -keyalg RSA -keysize 4096 -sigalg SHA256withRSA \
  -validity 10000 \
  -dname "CN=<APP> upload, O=<owner>"
```

Inspect what you made, and record the output somewhere durable:

```bash
keytool -list -v -keystore release.p12 -alias release
keytool -exportcert -rfc -keystore release.p12 -alias release -file release-cert.pem
keytool -printcert -file release-cert.pem
openssl x509 -in release-cert.pem -noout -fingerprint -sha256
```

The SHA-256 fingerprint that `keytool` prints as `Certificate fingerprints:` is the value that
identifies your publisher. It is what API providers, `assetlinks.json`, and any digest pin in CI must
use. Strip the colons and lowercase it before storing it as a secret.

Base64 for the secret, single line, no wrapping, on both platforms:

```bash
# Linux
base64 -w0 release.p12 > release.p12.b64
# macOS
base64 -i release.p12 | tr -d '\n' > release.p12.b64
wc -c release.p12.b64
```

Keep `*-cert.pem` and the `.b64` files out of git. Delete the `.b64` files once the secret is set.

## 4. GitHub secret names

Use the same names in every app so the workflows stay copy-pasteable; prefix with `<APP>_` only when
one organization holds several Android apps and the secrets live at organization level.

### Required for signing an APK

| Secret | Contents |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | base64 of `release.p12` |
| `ANDROID_KEYSTORE_PASSWORD` | store password |
| `ANDROID_KEY_ALIAS` | `<alias>` |
| `ANDROID_KEY_PASSWORD` | key password (often the same as the store password; still set it) |

### Strongly recommended

| Secret | Contents |
|---|---|
| `ANDROID_EXPECTED_CERT_SHA256` | hex SHA-256 of the signing certificate, no colons, lowercase. CI fails if the APK that comes out is not signed by this key. |
| `ANDROID_LINEAGE_BASE64` | base64 of the rotation lineage file, once a rotation has happened |
| `ANDROID_UPLOAD_KEYSTORE_BASE64`, `ANDROID_UPLOAD_KEYSTORE_PASSWORD`, `ANDROID_UPLOAD_KEY_ALIAS`, `ANDROID_UPLOAD_KEY_PASSWORD` | the Play upload key, kept separate from the app signing key |

### Only when signing hybrid v3.2 (section 9)

| Secret | Contents |
|---|---|
| `ANDROID_HYBRID_CLASSICAL_KEYSTORE_BASE64`, `ANDROID_HYBRID_CLASSICAL_KEY_ALIAS`, `ANDROID_HYBRID_CLASSICAL_KEY_PASSWORD` | the new classical key used in the hybrid block. Skip these if the same key can play this role in your rotation plan; see section 9. |
| `ANDROID_PQC_KEYSTORE_BASE64`, `ANDROID_PQC_KEY_ALIAS`, `ANDROID_PQC_KEY_PASSWORD` | the ML-DSA-65 key |
| `ANDROID_HYBRID_CLASSICAL_LINEAGE_BASE64`, `ANDROID_PQC_LINEAGE_BASE64` | the two lineages the hybrid block requires |

Setting them without a terminal session:

```bash
gh secret set ANDROID_KEYSTORE_BASE64            < release.p12.b64
gh secret set ANDROID_KEYSTORE_PASSWORD           # prompts, never lands in history
gh secret set ANDROID_KEY_ALIAS
gh secret set ANDROID_KEY_PASSWORD
gh secret set ANDROID_EXPECTED_CERT_SHA256
gh secret set ANDROID_KEYSTORE_BASE64 --env release   # environment-scoped instead of repository-wide
```

Rules that keep this from becoming the weakest link:

- **48 KB per secret.** GitHub rejects anything larger. `wc -c` the base64 before setting it; a
  PKCS12 holding an RSA-4096 key plus an ML-DSA-65 key is comfortably inside that, but a
  multi-key or unusually large keystore can exceed it.
- **Scope to an environment.** Put the secrets on a `release` environment with required reviewers
  and a tag-only deployment policy, so a workflow change cannot quietly use them on a branch.
- **Never repository-wide if avoidable.** Organization-level secrets visible to all repositories
  turn one compromised repo into a signing-key compromise.
- **Secrets are not readable back.** Record what you set where, and the fingerprint, in whatever
  password manager holds the offline backup. GitHub cannot show a secret again.

## 5. Job topology

Split building from signing. This is the single most valuable structural decision in the whole
setup, because a job that runs `npm ci`, `gradle`, or any project script with the keystore in its
environment has handed your signing key to every dependency in the tree.

```
build    (no secrets)  checkout -> build unsigned APK -> upload-artifact
sign     (secrets, environment: release)  download-artifact -> zipalign -> apksigner -> verify
publish  (contents: write)  download signed artifact -> attach to release
```

The signing job runs no project code: it downloads the artifact, runs `zipalign` and `apksigner`
from the pinned Build Tools, and checks the certificate digest. Nothing from the repository executes
with the key present.

Permissions and triggers, in the order they cause incidents:

- `permissions: contents: read` at workflow level; grant `contents: write` only to the publishing
  job.
- Never on `pull_request` or `pull_request_target`. Sign on `push: tags: ['v*']`, `release:
  published`, or `workflow_dispatch`. A `pull_request_target` workflow that checks out PR code and
  has access to secrets is a key exfiltration recipe.
- `concurrency` keyed on the version, so two runs do not race to upload the same release assets.
- Secrets are unavailable to workflows from forks, which is the desired behaviour, not a bug to
  work around.
- Pin third-party actions by commit SHA. Official `actions/*` at a major tag is the usual compromise.

One GitHub limitation worth knowing before writing the YAML: **the `secrets` context is not
available in a job-level or step-level `if:`.** Anything conditional on a secret has to be resolved
in a script step that reads it through `env:` and publishes the answer through `$GITHUB_OUTPUT`, then
gate later steps on that output. This is also how a workflow decides between "sign" and "fail
closed" when a secret is missing.

## 6. Signing an APK in CI

Full shape of the signing job, app-agnostic:

```yaml
name: Sign Android APK

on:
  push:
    tags: ['v*']
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: sign-${{ github.ref }}
  cancel-in-progress: true

jobs:
  sign:
    runs-on: ubuntu-latest
    environment: release
    steps:
      - uses: actions/download-artifact@v4
        with:
          name: unsigned-apk
          path: dist

      # apksigner is a Java tool. Java 21 is the floor; Java 24+ is required for ML-DSA keys.
      - uses: actions/setup-java@v5
        with:
          distribution: temurin
          java-version: '21'

      - uses: android-actions/setup-android@9fc6c4e9069bf8d3d10b2204b1fb8f6ef7065407 # v3
        with:
          packages: 'build-tools;<build-tools>'

      - name: Materialise the keystore
        shell: bash
        env:
          KEYSTORE_B64: ${{ secrets.ANDROID_KEYSTORE_BASE64 }}
        run: |
          set -euo pipefail
          install -m 700 -d "$RUNNER_TEMP/signing"
          printf '%s' "$KEYSTORE_B64" | base64 --decode > "$RUNNER_TEMP/signing/release.p12"
          test -s "$RUNNER_TEMP/signing/release.p12"
          echo "KEYSTORE=$RUNNER_TEMP/signing/release.p12" >> "$GITHUB_ENV"

      - name: Align
        shell: bash
        run: |
          set -euo pipefail
          cd dist
          "$ANDROID_HOME/build-tools/<build-tools>/zipalign" -p -f 4 app-unsigned.apk app-aligned.apk

      # Passwords reach apksigner through env:, never argv: `ps` shows every argument to every
      # process on the runner, and a failed step echoes the command line it ran.
      - name: Sign
        shell: bash
        env:
          KS_PASS: ${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
          KEY_PASS: ${{ secrets.ANDROID_KEY_PASSWORD }}
          KEY_ALIAS: ${{ secrets.ANDROID_KEY_ALIAS }}
        run: |
          set -euo pipefail
          cd dist
          "$ANDROID_HOME/build-tools/<build-tools>/apksigner" sign \
            --ks "$KEYSTORE" \
            --ks-key-alias "$KEY_ALIAS" \
            --ks-pass env:KS_PASS \
            --key-pass env:KEY_PASS \
            --v1-signing-enabled false \
            --v2-signing-enabled true \
            --v3-signing-enabled true \
            --out app-release.apk app-aligned.apk

      - name: Verify and pin the publisher
        shell: bash
        env:
          EXPECTED_SHA256: ${{ secrets.ANDROID_EXPECTED_CERT_SHA256 }}
        run: |
          set -euo pipefail
          cd dist
          APKSIGNER="$ANDROID_HOME/build-tools/<build-tools>/apksigner"
          "$APKSIGNER" verify --verbose --print-certs app-release.apk | tee verify.txt
          grep -q 'Verified using v2 scheme (APK Signature Scheme v2): true' verify.txt
          grep -q 'Verified using v3 scheme (APK Signature Scheme v3): true' verify.txt
          ACTUAL=$(awk '/certificate SHA-256 digest/ {print $NF; exit}' verify.txt)
          if [ "$ACTUAL" != "$EXPECTED_SHA256" ]; then
            echo "::error::APK signed by $ACTUAL, expected $EXPECTED_SHA256. Refusing to publish."
            exit 1
          fi

      - uses: actions/upload-artifact@v4
        with:
          name: signed-apk
          if-no-files-found: error
          path: dist/app-release.apk

      - name: Destroy local key material
        if: always()
        shell: bash
        run: rm -rf "$RUNNER_TEMP/signing"
```

Notes that prevent the common failures:

- **`zipalign` before signing, never after.** v2 signs the whole file; aligning afterwards produces
  a digest mismatch that only shows up at install time. Any tool that rewrites the ZIP (resource
  patching, `apktool`, re-adding assets) belongs before the `apksigner` step.
- **`apksigner sign` strips existing signatures.** Signing a Gradle-signed APK replaces its
  signature; that is fine, but it means the final signature set is decided here, not in Gradle.
- **`--v1-signing-enabled false` only when `minSdkVersion >= 24`.** For lower minimums leave v1 on,
  since Android 6 and older verify only that. Apps targeting API 30+ must carry v2 or newer
  regardless.
- **`printf '%s'`, not `echo`.** A trailing newline is tolerated by GNU `base64 --decode`, but a
  stripped leading `-` or a wrapped line is not, and a corrupt keystore reports as a wrong password.
  Assert `test -s`, and prefer pinning the keystore's own SHA-256 as a secret if a confusing
  "keystore password was incorrect" ever appears.
- **Never `set -x`, never `apksigner ... --ks-pass pass:$PASS`.** `env:` is the only input form that
  keeps the password out of the process table and out of the step log.
- **`$RUNNER_TEMP`, not the workspace.** Runner workspaces are what `actions/upload-artifact` and
  any later `git add` reach for by default. Keep the key outside, and delete it in an `always()`
  step.
- **Pin `<build-tools>` explicitly.** `apksigner` output, default schemes, and the available
  hybrid flags all move between Build Tools releases.
- **Skip-vs-fail is a policy decision, write it down.** Either a missing secret fails the release
  (correct when a signed artifact is required) or it skips the Android job and publishes the rest
  (correct when the app is multiplatform and Android is one artifact among several). Silently
  publishing an unsigned build that users cannot install is the one outcome to avoid.

## 7. Wiring Gradle, for the AAB path and local release builds

Gradle handles the upload key for `.aab` and gives developers a working release build. It does not
expose v3.2 hybrid signing through `signingConfigs`, so treat Gradle's output as final for bundles
only.

```groovy
def signingEnv = ['ANDROID_KEYSTORE_FILE', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD']
def missingSigning = signingEnv.findAll { !System.getenv(it) }
def hasSigning = missingSigning.isEmpty()

android {
    signingConfigs {
        if (hasSigning) {
            release {
                storeFile file(System.getenv('ANDROID_KEYSTORE_FILE'))
                storePassword System.getenv('ANDROID_KEYSTORE_PASSWORD')
                keyAlias System.getenv('ANDROID_KEY_ALIAS')
                keyPassword System.getenv('ANDROID_KEY_PASSWORD')
            }
        }
    }
    buildTypes {
        release {
            if (hasSigning) {
                signingConfig signingConfigs.release
            }
        }
    }
}

gradle.taskGraph.whenReady { graph ->
    def releaseRequested = graph.allTasks.any { it.project == project && it.name in ['assembleRelease', 'bundleRelease'] }
    if (releaseRequested && !hasSigning) {
        throw new GradleException("Release signing is required. Missing: ${missingSigning.join(', ')}")
    }
}
```

Why this shape: without the `whenReady` guard, a release build with no keystore quietly produces an
unsigned artifact, which is how unsigned builds reach users. With it, the build fails loudly and the
CI log names the missing variable. `ANDROID_KEYSTORE_FILE` is a path, so the workflow writes the
decoded keystore to `$RUNNER_TEMP` and exports that path through `$GITHUB_ENV`.

Do not create `keystore.properties`, `local.properties`, or a checked-in `.jks`. A `.gitignore` entry
for `*.p12`, `*.jks`, `*.keystore`, and `keystore.properties` costs nothing and catches the mistake
where it still can be caught.

## 8. Uploading to Play

- Sign the `.aab` with the **upload key**, upload it, and let Play sign what users install. The app
  signing key never has to exist in CI at all, which is the safest arrangement available.
- New apps are enrolled in quantum-ready hybrid signing automatically, with three Google-held keys:
  a classical RSA-4096 key and an ML-DSA-65 key for Android 17+, plus a separate classical key for
  Android 16 and below.
- Register **all three** fingerprints with API providers (Maps, OAuth, Firebase, Facebook Login) and
  in `assetlinks.json`, not just the upload key's. A certificate pin that only knows one of three
  keys breaks certain devices, not all of them, which is the hardest kind of bug to attribute.
- Losing the upload key is recoverable: export the new certificate with
  `keytool -export -rfc -keystore upload.p12 -alias upload -file upload_certificate.pem` and request
  a reset in the Play Console. Losing a self-managed app signing key is not recoverable, and Android
  developer verification makes that stronger: a lost signing key also costs you the ability to
  register packages for that identity.
- Play's APK signing scheme v4 is incompatible with quantum-ready hybrid apps and is disabled for
  them. Nothing to configure; just do not expect `.idsig` from Play for those apps.

## 9. Post-quantum: what is true today

Short version: APK signing has a real, shipping post-quantum path (APK Signature Scheme v3.2,
Android 17 / API 37), it is a **hybrid** of one classical key and one ML-DSA key, it protects only
devices on Android 17+, and for most apps the work is a decision rather than a migration.

Why it matters at all, given no quantum computer can forge a signature today: the signing key is not
a rotating credential. Its public half is embedded in every APK ever shipped, and it stays the root
of trust for installed copies for the app's whole life. Forgery is a future capability aimed at a
present, long-lived identity. That is a key-lifetime problem, not a today problem.

### Facts

| Fact | Detail |
|---|---|
| Scheme | APK Signature Scheme v3.2, block ID `0x70e1c89f`, Android 17 (API 37)+ only |
| Shape | exactly two signers, one classical (RSA/ECDSA) and one PQC; more or fewer fails verification |
| PQC algorithms | ML-DSA-65, ML-DSA-87 |
| Classical fallback | the APK must still carry a normal v3.0 or v3.1 block signed by a single classical key, so Android 16 and below can install it |
| Lineage | the hybrid block is an *implicit rotation*: both new signers must share the identical preceding signing history, so duplicate the app's existing lineage for both |
| No reuse | new key material only; existing keys must not be reused inside a hybrid block |
| No lone PQC signer | the platform does not verify a single PQC signer through v2, v3.0 or v3.1 |
| Stripping protection | minimum/maximum SDK attributes (`0xbf940529`, `0x9f06b79c`) written into the classical block, so deleting the v3.2 block to force a downgrade fails on Android 17+ |
| Rollback | grant the `ROLLBACK` capability to the original key K0 during first rollout, then remove it once the hybrid deployment is stable |
| Transitioning away | going hybrid → single signer requires both hybrid keys present in the new lineage and attesting to the new signer |
| Tooling | `apksigner` from Build Tools 37.x, `keytool` from JDK 24+ for ML-DSA keys |
| Blast radius | Android 16 and below verify the classical block only, so hybrid signing does not harden old devices; if the classical key falls, those devices fall with it |

Crypto detail worth stating so nobody over-reaches: Grover's algorithm halves the effective
strength of a hash, so SHA-256 digests remain comfortable. Shor's algorithm is what ends
RSA/ECDSA/EdDSA. Signatures are not exposed to harvest-now-decrypt-later, and a signature only has
to hold at the moment it is checked; the exposure is the lifetime of the identity.

### Decision table

| Situation | Do now | Later |
|---|---|---|
| New app on Play | nothing; hybrid enrolment is automatic | register the three fingerprints; plan annual key upgrades |
| Existing app on Play, classical key | keep signing bundles with the upload key | Play Console key upgrade, enforced for Android 17+ once done |
| Self-distributed APK, `minSdk < 37` | keep the classical signature; it is what old devices use | add the v3.2 block when Build Tools 37 and JDK 24+ are already in the image |
| Self-distributed APK, Build Tools 37+ available | add hybrid behind a workflow input, always keeping the classical fallback block | remove `ROLLBACK` from K0 after a stable release cycle |
| Test and sideload builds | never the release key; a debug or throwaway key | same |

Do not conflate two migrations that share an acronym: TLS and CA certificates moving off ECDSA
P-256 (with Chrome's 2027-03-15 deadline) and hybrid key agreement (X25519MLKEM768) are about network
traffic and server identity. APK signing is about update authority. Only the P-384/RSA-4096 key-size
choice overlaps, and that is why section 2 recommends them for new keys.

### Hybrid signing commands

**Verify** the flag names against your own tool before committing this to a workflow; this is new
surface and has moved between releases.

```bash
# 1. The ML-DSA key. JDK 24+.
keytool -genkeypair \
  -keystore pqc.p12 -storetype PKCS12 -alias pqc \
  -keyalg ML-DSA-65 -validity 10000 \
  -dname "CN=<APP> ML-DSA signing, O=<owner>"

# 2. A lineage per hybrid signer, both rotated from the same previous key.
apksigner rotate --out lineage-classical.bin \
  --old-signer --ks release.p12 --ks-pass env:KS_PASS \
  --new-signer --ks hybrid-classical.p12 --ks-pass env:KS_PASS
apksigner rotate --out lineage-pqc.bin \
  --old-signer --ks release.p12 --ks-pass env:KS_PASS \
  --new-signer --ks pqc.p12 --ks-pass env:KS_PASS

# 3. Sign with three roles: the classical fallback for Android 16 and below, then the two hybrid
#    signers, which must be declared with --hybrid-signer-role and given their lineages.
apksigner sign \
  --ks release.p12 --ks-pass env:KS_PASS \
  --next-signer --ks hybrid-classical.p12 --ks-pass env:KS_PASS \
    --hybrid-signer-role classical --signer-lineage lineage-classical.bin \
  --next-signer --ks pqc.p12 --ks-pass env:KS_PASS \
    --hybrid-signer-role pqc --signer-lineage lineage-pqc.bin \
  --hybrid-min-sdk-version 37 \
  --out app-release.apk app-aligned.apk
```

Observed behaviour worth designing around, from a published reproduction on Build Tools 37.0.0:

- `apksigner` throws a `NullPointerException`, not a useful error, if a hybrid signer is given no
  lineage, or if the two lineages do not both descend from the same previous key. Building the two
  lineages from one predecessor, as above, is the fix.
- `apksigner verify --print-certs` then reports `Verified using v3.2 scheme: true` plus a `V3.2
  Hybrid Classical Signer` and a `V3.2 Hybrid PQC Signer` line. Assert both, exactly as the digest
  check in section 6 does.
- The printed SDK range may show the still-in-development encoding, for example
  `minSdkVersion=36 (dev release=true)`, even when `--hybrid-min-sdk-version 37` was passed. Assert
  the signer lines, not the range text.
- A hybrid block adds roughly 20 KB to the APK. Noise inside a real app, and a reason to care if you
  ever put signatures on a wire of your own.
- Keep v4 off for hybrid APKs unless the tool and the distribution channel are known to support the
  pair; Play excludes v4 for quantum-ready apps.

The two-key hybrid shape means the signing job grows from one keystore to three (fallback,
hybrid-classical, PQC) plus two lineages. That is real secret-management surface for a benefit
limited to Android 17+ devices, which is the honest argument for landing the classical path first,
with the digest pin and the rotation runbook, and treating hybrid as a follow-up.

## 10. Rotation and lineage

Rotate when a key is compromised, expiring, or being upgraded to a stronger algorithm. Rotation is
what keeps installed apps able to update; it is also the only way into or out of a hybrid block.

```bash
apksigner rotate --out lineage.bin \
  --old-signer --ks release.p12 --ks-pass env:KS_PASS \
  --new-signer --ks release-2027.p12 --ks-pass env:KS_PASS

apksigner sign \
  --ks release.p12 --ks-pass env:KS_PASS \
  --next-signer --ks release-2027.p12 --ks-pass env:KS_PASS \
  --lineage lineage.bin \
  --out app-release.apk app-aligned.apk

apksigner lineage --in lineage.bin --print-certs
```

- By default the new key goes into a v3.1 block for Android 13+ and the old key keeps signing v3.0
  for Android 7-12. That is deliberate: AOSP does not recommend key rotation for Android 12 and
  earlier, because `checkSignatures` only resolves the lineage to the newest certificate from
  Android 13. `--rotation-min-sdk-version 28` forces the rotated key onto Android 9+; use it only
  when you already rotated on older platforms, and know that v3.0-style rotation has known problems
  on API 28-32.
- The lineage file is not a secret in the cryptographic sense and is irreplaceable in practice: it is
  the proof that the new key descends from the old one. Back it up with the keys and store it as
  `ANDROID_LINEAGE_BASE64`.
- Capabilities on old keys control what they may still do: install updates, share a UID, hold
  signature permissions, roll back. Revoke them with `apksigner lineage` if the old key leaked.
- Rotation changes the certificate, so every pin changes with it: the digest secret, API provider
  fingerprints, `assetlinks.json`, and any Play Integrity expectation. Plan those in the same change
  as the rotation, or you will ship an app that authenticates nowhere.

## 11. Failure modes

| Symptom | Usual cause | Fix |
|---|---|---|
| `Keystore password was incorrect` with a secret that is definitely right | base64 truncated or wrapped when copied into the secret | regenerate with `base64 -w0`, assert `test -s`, compare the keystore's SHA-256 |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` on update only | different key than the previous release | rotation with a lineage, or install over a clean uninstall in testing |
| `apksigner verify` fails with a chunk digest mismatch | APK modified after signing, typically `zipalign` or a resource rewrite | align first, sign last |
| Step log contains the store password | `--ks-pass pass:...` or `set -x` | `--ks-pass env:VAR` |
| Release built, no signature, install refused | signing optional in Gradle, `whenReady` guard missing | fail closed on missing keystore |
| `apksigner` refuses an `.aab` | bundles are JAR-signed only | Gradle `signingConfigs` or `jarsigner` |
| Hybrid sign attempts die with `NullPointerException` | a hybrid signer has no lineage, or the two lineages have different predecessors | one predecessor, two lineages |
| APK installs on new devices, not old ones | v1 disabled while `minSdk < 24`, or v3.2 block present without the classical fallback | keep v1 for old minimums; always keep the v3.0/v3.1 classical block |
| Workflow step is skipped although the secret exists | `secrets` used in an `if:` | resolve through `env:` into `$GITHUB_OUTPUT`, gate on the output |
| `Verifies` is true but the app is not yours | any key produces a valid signature | assert the certificate SHA-256, not the phrase |

## 12. Applying this to a new app

Ordered, with the check that proves each step.

1. **Find the build.** Locate the Gradle module producing the app, the application ID, `minSdkVersion`,
   `targetSdkVersion`, and the current `signingConfigs`. Confirm whether the app ships as an AAB, an
   APK, or both, and whether an existing release already uses a key. *Check:* `./gradlew
   :<module>:signingReport` lists the current signers.
2. **Recover or create the identity.** If a release was ever published, obtain that key and its
   lineage; do not generate a new one. Otherwise generate per section 3. *Check:* `keytool -list -v`
   shows the algorithm, size, alias, and validity end date past 2033-10-22.
3. **Record the fingerprint** from `keytool -printcert`. Store it in the repository's release notes
   or password manager, and as `ANDROID_EXPECTED_CERT_SHA256`.
4. **Set the secrets** from section 4, scoped to a `release` environment with required reviewers.
   *Check:* `gh secret list` shows the names; `wc -c` shows under 48 KB.
5. **Make the build produce an unsigned artifact** in a job with no secrets, and upload it with
   `actions/upload-artifact`. *Check:* the workflow log of the build job contains no secret
   reference.
6. **Add the signing job** from section 6: `$RUNNER_TEMP` keystore, `zipalign`, `apksigner` with
   `env:` passwords, `verify --print-certs`, digest assertion, cleanup. *Check:* a manual run
   produces `Verified using v2 scheme: true`, `v3 scheme: true`, and the expected digest.
7. **Add the fail-closed policy** in whichever of the two forms section 6 describes, and write the
   reason in a comment so nobody "simplifies" it later.
8. **Split the publish job** with `permissions: contents: write`, tag-triggered, concurrency-keyed.
   *Check:* re-running the workflow supersedes the first run instead of racing it.
9. **Guard the repository.** `.gitignore` for `*.p12`, `*.jks`, `*.keystore`, `keystore.properties`;
   no keystore in `actions/cache`; nothing signed uploaded to an artifact name a PR workflow can read.
10. **Document the runbook**: where the offline keys and lineage live, how to rotate, what pins to
    update, and who can approve the `release` environment. A future maintainer who cannot find the
    key has no app.
11. **Test a real update**, not just a fresh install: install release N, install N+1 over it, and
    confirm the package manager accepts it. Then test one deliberately wrong-key build and confirm
    it is refused.
12. **Only then, if wanted**, add hybrid v3.2 per section 9, behind a workflow input, with a
    rehearsal on Android 17 hardware and the classical fallback verified on Android 12.

Acceptance criteria for the whole exercise: secrets are the only place key material lives; no log,
artifact, or cache contains a password or keystore; an APK produced by the pipeline installs as an
update over the previous release; a build with a wrong key fails the workflow rather than shipping;
and the rotation runbook has been read by someone other than its author.

## Sources

- AOSP, APK signature scheme v3.2 — `https://source.android.com/docs/security/features/apksigning/v3-2`
- AOSP, APK signature scheme v3 and v3.1 — `https://source.android.com/docs/security/features/apksigning/v3`, `.../v3-1`
- Android Developers, `apksigner` reference — `https://developer.android.com/tools/apksigner`
- Android Developers, Sign your app — `https://developer.android.com/studio/publish/app-signing`
- Google Play Console Help, Use Play App Signing (quantum-ready keys, three fingerprints, v4
  incompatibility, key upgrade) — `https://support.google.com/googleplay/android-developer/answer/9842756`
- Google Security Blog, "Post-quantum security on Android: From hardware to applications",
  2026-12-10 — `https://blog.google/security/post-quantum-security-on-android/`
- Google Security Blog, "Security for the Quantum Era: Implementing Post-Quantum Cryptography in
  Android", 2026-03-25 — `https://blog.google/security/security-for-the-quantum-era-implementing-post-quantum-cryptography-in-android/`
- Reproduction of v3.2 hybrid signing on Build Tools 37.0.0 with JDK 25 `keytool`, including the
  lineage and flag names — `https://ecdsa.com/learn/apk-signature-schemes` (2026-10-20)
- NIST FIPS 204 (ML-DSA), FIPS 203 (ML-KEM)
