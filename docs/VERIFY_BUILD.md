# Verifying an AnChat build

AnChat ships in three builds: the App Store app (`appstore`, iOS), the Google
Play app (`play`, Android) and the APK we publish ourselves (`direct`, Android,
for GrapheneOS and direct download). This page is how anyone checks that the
build they hold is the published source and nothing else.

What each build lets you check, in short:

| Build | What you can prove from the copy you hold | How |
|---|---|---|
| APK (`direct`) | today: the JavaScript (the whole app's logic) byte for byte, and the Rust core's hash. **Not yet:** the whole APK byte for byte (the Gradle packaging, the C++ glue and Linux `hermesc` are not measured reproducible, §8) | rebuild the bundle (§4); the whole-APK comparison (§5) is how it will be checked |
| Google Play | the JavaScript byte for byte. **Not yet:** the Kotlin/Java and native code (code transparency is not added to our AABs yet, §6) | bundletool against the phone's split APKs (§6) |
| App Store | the JavaScript byte for byte (it is a resource, not encrypted); NOT the native executable | compare `main.jsbundle` and `assets/` (§7) |

The JavaScript bundle is most of the app: every screen, the sync engine, the
outbox, the protocol orchestration. The cryptography itself lives in the Rust
core (`native/crypto-core`), which is native code.

## 1. What every release publishes

Every release attaches these files to its GitHub release (https://github.com/anchat-io/anchat/releases, tag `v<version>-<build>`); the repository holds none of them:

| File | What it is |
|---|---|
| `HASHES.txt` | the sha256 of each build the release publishes (`shasum -a 256` format): the App Store `.ipa`, the Google Play `.aab` and the APK, each named `anchat-<version>-<build>-<channel>.<ipa|aab|apk>` (written by `scripts/release-check.mjs`). Only the APK is a file you can download and check; the other two lines are what we uploaded to the stores |
| `REPRO-HASHES.txt` | everything a rebuild needs and must match, one fact per line (below) |
| `anchat-<version>-<build>-overlay.tar.gz` | the release's config overlay without its env files (below) |
| `*.sig` | the signature of each hashes file, made by the release key (an SSH signing key) |
| `allowed_signers` | the release key's public half (fingerprint `SHA256:46S2omcR5iSf2fx8qxdGGkehZ/37XgeNkxyZh8OZxpY`). Take it from a second place too: the AnChat website publishes the same key |

```bash
ssh-keygen -Y verify -f allowed_signers -I release@anchat.io -n anchat-release \
  -s REPRO-HASHES.txt.sig < REPRO-HASHES.txt
ssh-keygen -Y verify -f allowed_signers -I release@anchat.io -n anchat-release \
  -s HASHES.txt.sig < HASHES.txt
shasum -a 256 -c --ignore-missing HASHES.txt    # the APK you downloaded, under its published name
```

`scripts/repro/release-hashes.mjs` writes `REPRO-HASHES.txt` and the overlay archive into
`dist/release/<version>-<build>/`, from the release's own outputs (the `bundle-hash.mjs`
directories of all three channels, the Rust library of each shipped target, the APK, the AAB
and the overlay: every one required, a run lacking any is refused naming what is
missing). It refuses inputs that disagree (a bundle built with other public values, a
non-production build, an `overall` that is not its files', bundles built under different Node
versions) and prints the signing command; it never signs (the release key is the maintainers').
After a first `#` comment line, one fact per line, `<key> <value>`:

- `version`, `build`: the app version and `BUILD_NUMBER` (iOS `CFBundleVersion`, Android
  `versionCode`);
- `tag`, `commit`, `tree`: the release tag, the commit it points at, and that commit's tree.
  The release is built from exactly that commit of the public repository
  (`git rev-parse HEAD^{tree}` on your checkout must print the tree);
- `node`: the Node.js version the bundles were built with (the `.nvmrc` one, written with a
  leading `v`);
- `overlay <sha256>  <file>`: the overlay archive. It holds `app-identity.json`, `networks.json`,
  the pinned public keys in `keys/` and the Google Play build's `google-services.prod.json`
  (`scripts/deployment-config.cjs`): the app id, the network table, the pins and the Firebase
  config are inputs of the builds, and the repository names none. Every value in it is public
  and readable in the app anyway;
- `public-env`: the public configuration the bundles were built with (the `EXPO_PUBLIC_*` values
  `.env.example` names: the namespace's gateway, the namespace, the push server; none is a
  secret), as the JSON `bundle-hash.mjs --public-env` takes;
- `bundle <channel>`: `bundle-hash.mjs`'s `overall` hash per channel, and `bundle-file
  <channel>` its `shipped.sha256` lines (the Hermes bytecode bundle and every bundled asset);
- `rust <target>`: the Rust core's static library per shipped target (`aarch64-apple-ios`,
  `aarch64-linux-android`, `x86_64-linux-android`), sha256;
- `apk`, `apk-cert-sha256`, `aab`: the APK's sha256 and its signing certificate's SHA-256, and
  the AAB's sha256.

## 2. The pinned toolchain

Everything below is read from the repository's own files at the tagged commit;
a different version of any of them is a different build.

| Tool | Version | Where it is pinned |
|---|---|---|
| Node.js | 22.23.4 | `.nvmrc` (`bundle-hash.mjs` refuses any other); `package.json` `engines` allows `>=22.23.4 <23` |
| pnpm | 10.34.9 (with its sha512) | `package.json` `packageManager` (Corepack) |
| JS dependencies | exact | `pnpm-lock.yaml` (`pnpm install --frozen-lockfile`) |
| Expo SDK | 57.0.33 (`@expo/cli` 57.0.34) | `package.json`, lockfile |
| React Native | 0.86.3 | `package.json`, lockfile |
| Hermes compiler | `hermes-compiler` 250829098.0.17 | lockfile (React Native's dependency) |
| Gradle | 9.3.1 | `node_modules/expo/template.tgz` → `android/gradle/wrapper` (written by `expo prebuild`) |
| Android Gradle Plugin | 8.12.0 | `react-native/gradle/libs.versions.toml` |
| Kotlin | 2.1.20 | `react-native/gradle/libs.versions.toml` |
| Android NDK | 27.1.12297006 | `react-native/gradle/libs.versions.toml` |
| Android SDK | compileSdk / targetSdk 36, build-tools 36.0.0, minSdk 34 | `libs.versions.toml`; `app.config.js` (expo-build-properties) |
| Java | JDK 17 | the JVM toolchain React Native 0.86's Gradle plugin is built for; **not pinned in the repository** (see §8) |
| Rust | 1.94.0, with the four phone targets | `native/crypto-core/rust-toolchain.toml` (rustup installs it on first use); `.github/workflows/ci.yml` `RUST_TOOLCHAIN` says the same |
| cargo-ndk | 4.1.2 | `scripts/crypto-core-build.mjs` refuses any other (`cargo install cargo-ndk --version 4.1.2 --locked`) |
| uniffi-bindgen-react-native | 0.31.0-6 | `package.json`, lockfile |
| Rust crates | exact | `native/crypto-core/Cargo.lock`. The phone builds do not pass `--locked`: after a build, `git status` must show the file unchanged |
| Xcode | the build machine's (we build locally); **not pinned** by a repository file | iOS deployment target 18.0 (`app.config.js`) |
| CocoaPods | the build machine's; **not pinned** by a repository file | `ios/Podfile.lock` (generated by `expo prebuild`) records the one used |

TinyGo and Go build the server functions, not the apps; they play no part here.

## 3. Get the source and the toolchain

Keep the release's files (`allowed_signers`, `REPRO-HASHES.txt`, the overlay archive) in one
directory, and clone beside them, so that they are `..` from the checkout:

```bash
git clone https://github.com/anchat-io/anchat anchat && cd anchat
git -c gpg.ssh.allowedSignersFile="$PWD/../allowed_signers" tag -v <tag>   # signed by the release key
git checkout <tag>
git rev-parse HEAD^{tree}               # must be REPRO-HASHES.txt's `tree`
nvm install "$(cat .nvmrc)"             # must be REPRO-HASHES.txt's `node` (there with a leading v)
corepack enable
pnpm install --frozen-lockfile
grep '^overlay ' ../REPRO-HASHES.txt; shasum -a 256 ../anchat-*-overlay.tar.gz   # the same sha256
mkdir ../overlay && tar -xzf ../anchat-*-overlay.tar.gz -C ../overlay
export ANCHAT_CONFIG_DIR="$PWD/../overlay"
```

**Not yet:** a container image that pins every tool of §2 (JDK 17, the Android SDK and NDK,
Rust with its Android targets, cargo-ndk) by digest. Until it is published, the Android steps
below run on your own machine with the versions of §2.

## 4. The JavaScript bundle (all three builds)

```bash
sed -n 's/^public-env //p' ../REPRO-HASHES.txt > /tmp/public-env.json
node scripts/repro/bundle-hash.mjs --channel <appstore|play|direct> --variant production \
  --public-env /tmp/public-env.json --out /tmp/bundle-<channel>
```

It runs only under the Node `.nvmrc` pins, and exactly what the native build runs (`expo export:embed --dev false
--minify false --reset-cache` (as both native builds run it for Hermes), then `hermesc` with the platform's own flags,
`scripts/repro/repro-lib.cjs` `hermescArgs`, held to React Native's own scripts
by `tests/specs/repro-lib.test.ts`), and prints a sha256 per shipped file and an
`overall` hash. It takes the public configuration only from `--public-env`: it
drops every `EXPO_PUBLIC_*` of your shell and refuses to run when an env file
that `app.config.js` or Expo would load (the overlay's `.env.prod`, `.env`,
`.env.production`, …) exists.

The `overall` hash must equal the `bundle <channel>` line of `REPRO-HASHES.txt`. To see what
differs:

```bash
sed -n 's/^bundle-file <channel> //p' ../REPRO-HASHES.txt > published-shipped.sha256
node scripts/repro/compare.mjs --manifests published-shipped.sha256 /tmp/bundle-<channel>/shipped.sha256
node scripts/repro/compare.mjs <dir A> <dir B>     # two exports, or an export and an unpacked app
```

`compare.mjs` names files only on one side and files that differ and, when it
compares directories, for each differing file the first differing byte, the
bytes around it, and what ties it to a machine (home and temp paths, its own
directory, timestamps). It exits 0 when both sides are the same and 1 when
they differ.

The bytecode bundle sits in the app as `assets/index.android.bundle` (Android)
and `main.jsbundle` (iOS); the assets as `res/drawable-*/`, `res/raw/` (Android,
after aapt2) and `assets/` (iOS).

## 5. The APK (`direct`)

The APK is the one build that can be compared whole: nothing in it is
encrypted or rewritten by a store. **Not yet byte-identical:** today only the
JavaScript bundle (§4) and the Rust core's static library are measured
reproducible; the Gradle packaging (aapt2, D8/R8, the baseline profile), the
C++ glue `libanchat-crypto-core.so` and the Linux `hermesc` are not (§8). A
difference in those entries is a finding to report, not proof of a different
source.

1. Build the release APK from the tag (§3's checkout and overlay). The release
   build type is signed, so give it a throwaway key of your own; step 2 ignores
   the signature:
   ```bash
   keytool -genkeypair -keystore /tmp/throwaway.jks -alias t -keyalg RSA -keysize 4096 \
     -validity 1 -storepass throwaway -keypass throwaway -dname CN=verifier
   printf 'storeFile=/tmp/throwaway.jks\nstorePassword=throwaway\nkeyAlias=t\nkeyPassword=throwaway\n' \
     > /tmp/throwaway.properties
   export ANCHAT_CHANNEL=direct APP_VARIANT=production NODE_ENV=production
   # The public values (§4's /tmp/public-env.json): the build's own bundle export reads them here.
   export $(node -e 'for (const [k, v] of Object.entries(require("/tmp/public-env.json"))) console.log(`${k}=${v}`)')
   export ANCHAT_KEYSTORE_PROPERTIES=/tmp/throwaway.properties   # plugins/withSigningKeystore.js
   npx expo prebuild --platform android --clean
   pnpm crypto-core:build:android
   (cd android && ./gradlew :app:assembleRelease)
   ```
   The APK is `android/app/build/outputs/apk/release/app-release.apk`.
2. Compare it with the published APK, ignoring only the signature. The APK
   signature (v2/v3, minSdk 34 needs no v1) lives in the APK Signing Block,
   which is not a zip entry, so:
   - **whole-file proof** (once the packaging is reproducible): copy the
     published APK's signing block onto your build (a tool such as
     `apksigcopier` does this); the result must be byte-identical to the
     published file;
   - **entry by entry**: unzip both and
     `node scripts/repro/compare.mjs --ignore '^META-INF/' published/ local/`.
     Every entry, the DEX, the native libraries (the Rust core is linked into
     `lib/<abi>/libanchat-crypto-core.so`), `resources.arsc`, the manifest and
     `assets/index.android.bundle`, must be the same.
3. `apksigner verify --print-certs published.apk`: the certificate's SHA-256
   must be the `apk-cert-sha256` line of `REPRO-HASHES.txt`.

## 6. Google Play (`play`)

Play does not install our AAB. It signs with the app signing key Google holds
(Play App Signing) and builds split APKs for each phone (`base.apk`,
`split_config.arm64_v8a.apk`, `split_config.<density>.apk`, language splits).
It also writes into the base manifest (`com.android.vending.derived.apk.id`,
the source stamp `com.android.stamp.source` / `com.android.stamp.type`) and adds
the source-stamp signature. So a byte comparison of the phone's APKs with ours
fails by construction on the signature, the manifest and the stamp; everything
else can be compared:

1. Build the AAB from the tag (§5's step 1 with `ANCHAT_CHANNEL=play` and
   `./gradlew :app:bundleRelease`; it is
   `android/app/build/outputs/bundle/release/app-release.aab`) and compare it
   entry by entry with the one we uploaded, whose sha256 is the `aab` line of
   `REPRO-HASHES.txt` (the end of this section says which entries are left out).
2. Pull the installed splits: `adb shell pm path <app id>`, `adb pull` each.
3. Make the same splits from your AAB for that phone:
   `bundletool build-apks --bundle app.aab --output local.apks --connected-device`
   (or `--device-spec` from `bundletool get-device-spec`), and unzip them.
4. Compare each split entry by entry with
   `compare.mjs --ignore '^META-INF/' --ignore '^AndroidManifest\.xml$' …`, and
   compare the manifests as text (`aapt2 dump xmltree --file AndroidManifest.xml`):
   they must differ only by Play's meta-data and stamp entries.
5. Code transparency (**not yet**: our AABs do not carry it yet; this is how
   it will work). A release AAB with our code-transparency signature, under a
   key Google never holds, lets
   `bundletool check-transparency --mode=connected_device --package-name=<app id>`
   prove the DEX and native libraries on the phone are the ones we signed
   (and prints the key's certificate fingerprint, which must be the one the
   release notes and the AnChat website publish). It does not cover
   assets: the JavaScript is step 4's.

### The maintainers' steps for code transparency

Not done yet; no script in the repository runs these steps. The key is the
maintainers', made once and never given to Google or to anyone building for us:

1. Make the key (RSA 3072 or more; bundletool refuses smaller) in a keystore
   kept with the release key:
   `keytool -genkeypair -alias code-transparency -keyalg RSA -keysize 4096 -validity 10000 -keystore code-transparency.jks`.
2. Publish its certificate's SHA-256 in the release notes and on the website, from
   `keytool -list -v -keystore code-transparency.jks -alias code-transparency`.
3. For each Play release, after `./gradlew :app:bundleRelease` and before the
   upload signing:
   `bundletool add-transparency --bundle=app-release.aab --output=app-release-ct.aab --ks=code-transparency.jks --ks-key-alias=code-transparency`,
   then sign `app-release-ct.aab` with the upload key and upload that one. Its
   sha256 is the `aab` line of `REPRO-HASHES.txt`.
4. Check it before the upload:
   `bundletool check-transparency --mode=bundle --bundle=app-release-ct.aab`.

A verifier's AAB built from the tag has no transparency file (the key is not in
the source), so the AAB comparison of step 1 is done on the AAB with
`BUNDLE-METADATA/com.android.tools.build.bundletool/code_transparency_signed.jwt`
and the upload signature (`META-INF/`) left out:
`compare.mjs --ignore '^META-INF/' --ignore 'code_transparency_signed\.jwt$' published-aab/ local-aab/`.

## 7. The App Store (`appstore`)

Apple encrypts the executables of an App Store app with FairPlay (the main
binary, the notification extension's, every embedded framework's), and only for
the account that downloaded it. A byte comparison of the native code with a
source build is therefore impossible from the store download, and the Rust core
is linked into the main executable. What is NOT encrypted is the app's
resources, and the JavaScript is a resource:

- **Can be verified:** `main.jsbundle` (Hermes bytecode) and the `assets/`
  directory of `AnChat.app` against §4's `shipped.sha256`, byte for byte. Get
  the `.ipa` with Apple Configurator (it caches the downloaded `.ipa`), unzip it,
  and run `compare.mjs` on `Payload/AnChat.app` against the export's `shipped/`
  (only the bundle and `assets/` are expected to be in both).
- **Can be verified, but not tied to the store binary:** the Rust core.
  Rebuild it from the tag (`pnpm crypto-core:build:ios`, on a Mac with Xcode)
  and match the sha256 of
  `native/crypto-core/target/aarch64-apple-ios/release/libanchat_crypto_core.a`
  with the `rust aarch64-apple-ios` line of `REPRO-HASHES.txt`. That proves our published hash is the source's;
  it cannot prove the encrypted executable links that library.
- **Cannot be verified:** the native executable (Expo and React Native's native
  code, our Swift and Objective-C, the linked Rust core), the notification
  extension, and anything Apple's App Store processing changes (signature,
  `SC_Info`, compiled asset catalogs after app thinning).

## 8. What is reproducible today, measured

**Reproducible, measured:**

- The JavaScript of all three channels: every release's `bundle` lines are
  rebuilt from a fresh checkout at another absolute path (§3, §4) before it is
  published. `release-build.mjs` has the iOS build write the bundle's source
  map outside the app (`SOURCEMAP_FILE`), so `hermesc` runs there with the
  flags of `hermescArgs` and leaves no build-machine path in `main.jsbundle`.
  The Hermes bytecode holds no path or time.
- The iOS `hermesc` (CocoaPods' `hermes-engine`) and the npm `hermes-compiler`
  one give the same bytes for the same bundle and flags; `-w` changes nothing.
- The Rust core's static library (what both apps link): identical across two
  target directories and two source paths, and, with the path remap below,
  free of any absolute path.

**Fixed:**

| What | Why | Fix |
|---|---|---|
| The Rust static library on another machine | Panic locations of every dependency carried the absolute `CARGO_HOME` (`$HOME/.cargo/registry/src/…`). Cargo's `trim-paths` would remove them but is unstable in 1.94. | `scripts/crypto-core-build.mjs` writes `native/crypto-core/target/remap.toml` (`[target.'cfg(all())'] rustflags = ["--remap-path-prefix=<CARGO_HOME>=/cargo"]`, a cfg table, so it is joined with `native/crypto-core/.cargo/config.toml`'s and ubrn's Android flags) and every cargo build of the core reads it: its own `cargo build --config`, and ubrn's through `modules/anchat-crypto-core/ubrn.config.yaml` `cargoExtras` (android, ios). |
| The Rust toolchain of the phone builds | Only CI pinned 1.94.0. | `native/crypto-core/rust-toolchain.toml`, with the four phone targets. |
| cargo-ndk | Unpinned install. | `crypto-core-build.mjs` refuses any version but 4.1.2. |
| The C++ glue of the core (`libanchat-crypto-core.so`) | clang writes source paths (`__FILE__`, debug info). | `-ffile-prefix-map=<repository root>=.` in `modules/anchat-crypto-core/android/CMakeLists.txt`, which `modules/anchat-crypto-core/ubrn.config.yaml` `noOverwrite` keeps from being regenerated. Not measured yet (no native build). |
| The build machine's paths in the apps | clang wrote the repository and home paths into the native libraries (`libappmodules.so`, the codegen libraries, the iOS executable); Swift's `#filePath` literals and the dSYM paths (the checkout and Xcode's DerivedData) kept them too; the Play build's config named the Firebase file by its absolute path. | A production release is built from a checkout outside the home directory (`release-build.mjs` refuses otherwise): no flag remaps Swift's `#filePath`; Xcode's DerivedData is inside the checkout. `plugins/withReproducibleBuild.js` passes `-ffile-prefix-map` for the home directory and the repository to the app module's CMake build, and `release-build.mjs` the same maps to Xcode (`-file-prefix-map` for Swift), for debug info and `__FILE__`. `app.config.js` names the Firebase file by its overlay name, not a path. `release-check.mjs` refuses an APK, AAB or IPA that holds the build machine's home directory. |
| `META-INF/version-control-info.textproto` in the APK/AAB | AGP 8.3+ writes the git commit and the checkout's state, which would tie the APK to how it was checked out rather than to its source. | `plugins/withReproducibleBuild.js`: `vcsInfo { include = false }` on the release build type. |

These change the native libraries and the Android project: they reach a phone
only with a native rebuild (`expo prebuild` and the core rebuilt).

**Open:**

| What | Why | Where it goes |
|---|---|---|
| JDK and the Android SDK/NDK packages | No repository file names them. | The container image (§3, not yet published). |
| Xcode | No repository file names it; we build locally. | The release notes name the Xcode a release was built with. |

**Not reproducible, and not shipped:**

| What | Why |
|---|---|
| The Node test binding (`libanchat_crypto_core.dylib`) | Its `LC_UUID` and ad-hoc signature differ on every link, even in place. It is the Jest binding. |
| The source maps | `hermesc` writes the bundle's absolute input path into its map. |

The public configuration (`EXPO_PUBLIC_*`) is an input of the bundle like the
source: the release names its values (§1), and `bundle-hash.mjs` takes nothing
else.

Not measured yet: Linux `hermesc` against macOS `hermesc` output, the Gradle
packaging (aapt2, D8/R8, the baseline profile), and the iOS app as a whole.
