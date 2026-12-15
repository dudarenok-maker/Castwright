# flutter_secure_storage 10.x to 11.x: Android stored-value compatibility

Parent: #5919 (step 3 of 6). Tracking issue: #4726 (deps-watch, stays open).
Question: does a value written by `flutter_secure_storage` 10.x on Android stay
readable after the companion app updates to 11.x? `SecurePairingStore`
(`apps/android/lib/src/data/pairing_store.dart`) keeps the paired-server JSON
(url, token, cert fingerprint) under `paired_server` and the pinned CA PEM under
`paired_server_ca_pem`. If the bump made them unreadable, every install would
lose its pairing on update.

## Versions compared

- 10.x: `flutter_secure_storage` 10.3.1 (the version in `apps/android/pubspec.lock`).
- 11.x: `flutter_secure_storage` 11.2.0 (latest on pub.dev, 2026-09-16).
- Both published tarballs were downloaded from pub.dev and their `android/`
  sources diffed. In both versions the Android code lives inside the
  `flutter_secure_storage` package itself (`android/src/main/java/com/it_nomads/fluttersecurestorage/`).
  11.2.0 does not depend on a separate `flutter_secure_storage_android` package
  (its dependencies are `meta`, `flutter_secure_storage_web`, `_linux`, `_darwin`,
  `_windows` and `_platform_interface`). Paths below are relative to that Java directory.
- Defaults in play: `SecurePairingStore` passes no `AndroidOptions`, so the
  package defaults decide everything.

## Changelog entries that touch Android storage

From the 11.2.0 `CHANGELOG.md`, entry `11.0.0` (2026-08-06), quoted:

> **Breaking changes**
> items deprecated in v10 have been removed.
> Any data saved using deprecated algorithms or features will be unusable after this upgrade. If you used a version prior to v10, upgrade to v10 first so existing data is migrated.
>
> - Removed `KeyCipherAlgorithm.RSA_ECB_PKCS1Padding`. Upgrade to v10 first so existing data is migrated to `RSA_ECB_OAEPwithSHA_256andMGF1Padding` before upgrading to v11.
> - Removed `StorageCipherAlgorithm.AES_CBC_PKCS7Padding`. Upgrade to v10 first so existing data is migrated to `AES_GCM_NoPadding` before upgrading to v11.
> - Removed `encryptedSharedPreferences` parameter from `AndroidOptions` and `AndroidOptions.biometric`. The Jetpack Security (EncryptedSharedPreferences) backend is no longer supported; any remaining data was automatically migrated to custom cipher storage in v10.
> - Removed `sharedPreferencesName` from `AndroidOptions`. Use `storageNamespace` instead for full namespace isolation.
> - Raised `minSdk` to 24 and `compileSdk` to 37. ...

Later entries (11.1.0, 11.1.1, 11.2.0) are biometric, namespace and `deleteAll`
fixes. The one that matters here: `**android:** scope deleteAll to the key prefix
instead of clearing the file` (11.2.0). None changes the default on-disk format.

The 10.3.1 entry is two biometric fixes and is unrelated.

Reading: 11.x only drops data written with the two deprecated 9.x-era ciphers
(RSA PKCS1 key wrap, AES-CBC storage). Data in the 10.x default format
(RSA-OAEP key wrap, AES-GCM storage) is the format 11.x keeps.

## Native facts per version

Neither `SecurePairingStore` nor the defaults use `sharedPreferencesName`,
`storageNamespace`, biometrics or `encryptedSharedPreferences`.

### Preferences file and key prefix: identical

- 10.3.1 `FlutterSecureStorageConfig.java:15-16`:
  `private static final String DEFAULT_PREF_NAME = "FlutterSecureStorage";`
  `private static final String DEFAULT_KEY_PREFIX = "VGhpcyBpcyB0aGUgcHJlZml4IGZvciBhIHNlY3VyZSBzdG9yYWdlCg";`
- 11.2.0 `FlutterSecureStorageConfig.java:16-17`: the same two constants, byte for byte.
- Stored value key is `prefix + "_" + key` in both (11.2.0 `FlutterSecureStorage.java:48`).

### Default ciphers: identical

- 10.3.1 `FlutterSecureStorageConfig.java:26-27`:
  `DEFAULT_STORAGE_CIPHER_ALGORITHM = "AES_GCM_NoPadding"`, `DEFAULT_KEY_CIPHER_ALGORITHM = "RSA_ECB_OAEPwithSHA_256andMGF1Padding"`.
- 11.2.0 `FlutterSecureStorageConfig.java:27-28`: the same.
- Dart side, 10.3.1 `lib/options/android_options.dart:84-87` and 11.2.0 `:56-59`:
  `keyCipherAlgorithm = KeyCipherAlgorithm.RSA_ECB_OAEPwithSHA_256andMGF1Padding`,
  `storageCipherAlgorithm = StorageCipherAlgorithm.AES_GCM_NoPadding`.

### Keystore alias and wrapped data key: identical

- 10.3.1 `ciphers/KeyCipherImplementationRSAOAEP.java:30`:
  `return context.getPackageName() + ".FlutterSecureStoragePluginKeyOAEP" + config.getKeyAliasSuffix();`
- 11.2.0 `ciphers/KeyCipherImplementationRSAOAEP.java:41`:
  `keyAlias = context.getPackageName() + ".FlutterSecureStoragePluginKeyOAEP" + config.getKeyAliasSuffix();`
  (11.x inlines the old `RSA18` base class; the alias, `RSA/ECB` + OAEP spec
  `DIGEST_SHA256` + `ENCRYPTION_PADDING_RSA_OAEP` and the 25-year certificate are unchanged.)
- The AES data key is stored RSA-wrapped under the same preferences key in both:
  10.3.1 `ciphers/StorageCipherImplementationGCM.java:21` and 11.2.0 `:21`:
  `private static final String SHARED_PREFERENCES_KEY = "AESVGhpcyBpcyB0aGUga2V5IGZvciBhIHNlY3VyZSBzdG9yYWdlIEFFUyBLZXkK";`
  Unwrap path is `rsaCipher.unwrap(encrypted, KEY_ALGORITHM)` at 10.3.1 `:41` and 11.2.0 `:43`.
  The only diff in that file is two new package-visible aliases of those same constants
  (`WRAPPED_KEY_PREF`, `WRAPPED_KEY_ALGORITHM`, 11.2.0 `:22-23`).

### Algorithm markers and migration: this is where 11.x differs

Both versions record which algorithms wrote the data in the preferences file under
`FlutterSecureSAlgorithmKey` and `FlutterSecureSAlgorithmStorage`
(`ciphers/StorageCipherFactory.java:13-15` in both).

10.3.1 `ciphers/StorageCipherFactory.java:16-17,28-39`:

```java
private static final KeyCipherAlgorithm DEFAULT_KEY_ALGORITHM = KeyCipherAlgorithm.RSA_ECB_PKCS1Padding;
private static final StorageCipherAlgorithm DEFAULT_STORAGE_ALGORITHM = StorageCipherAlgorithm.AES_CBC_PKCS7Padding;
...
if (savedKeyCipherAlgorithm == null || savedStorageCipherAlgorithm == null) {
    // Migration from v9.2.4 or v10.0.0-beta.4:
    // No algorithm markers exist in SharedPreferences, which means the data was encrypted
    // with the historical v9.2.4 defaults. ...
    savedKeyAlgorithm = DEFAULT_KEY_ALGORITHM;        // RSA_ECB_PKCS1Padding
    savedStorageAlgorithm = DEFAULT_STORAGE_ALGORITHM; // AES_CBC_PKCS7Padding
```

Then `FlutterSecureStorage.java:270-272` (10.3.1): `if (storageCipherFactory.requiresReEncryption()) { ... handleKeyMismatch(configSource, callback, null, "Algorithm changed detected");`
re-encrypts to the current defaults and `storeCurrentAlgorithms(editor)` (`:569`, `:1009`) writes the new markers.
So after the first access under 10.x with default options, a 9.x-written value
is stored as RSA-OAEP + AES-GCM with matching markers.

11.2.0 `ciphers/StorageCipherFactory.java:14-15,26-37`:

```java
private static final KeyCipherAlgorithm DEFAULT_KEY_ALGORITHM = KeyCipherAlgorithm.RSA_ECB_OAEPwithSHA_256andMGF1Padding;
private static final StorageCipherAlgorithm DEFAULT_STORAGE_ALGORITHM = StorageCipherAlgorithm.AES_GCM_NoPadding;
...
if (savedKeyCipherAlgorithm == null || savedStorageCipherAlgorithm == null) {
    // No algorithm markers exist, treat as a fresh install using current defaults.
    // v11 requires users to have migrated through v10 first; data from v9 or earlier
    // without markers is treated as if it uses the current defaults.
```

and `ciphers/KeyCipherAlgorithm.java:21-24` / `ciphers/StorageCipherAlgorithm.java:21-24`:

```java
if ("RSA_ECB_PKCS1Padding".equals(name)) {
    // Removed in v11. Map to OAEP so the plugin can initialise; old
    // ciphertext is unreadable and will be cleared by resetOnError.
```

A value written by 10.x with default options carries markers
`RSA_ECB_OAEPwithSHA_256andMGF1Padding` and `AES_GCM_NoPadding`. 11.x then has
`savedKeyAlgorithm == currentKeyAlgorithm` and `savedStorageAlgorithm == currentStorageAlgorithm`,
so `requiresReEncryption()` (11.2.0 `:59`) is false, no migration or wipe path
(`FlutterSecureStorage.java:357-359`) is entered, and the read goes through the
same alias, the same wrapped AES key and the same GCM cipher as 10.x wrote it.

### Decrypt failure handling

- Dart default is `resetOnError = true` in both (10.3.1 `android_options.dart:80`, 11.2.0 `:51`).
- On a failed read, 11.2.0 `FlutterSecureStorage.java:1316-1345` (`handleStorageError`) deletes the
  failed key (or all data) when `config.shouldDeleteOnFailure()` and retries; `:423-429`
  route cipher exceptions at initialisation to `handleKeyMismatch`, which deletes all
  data and keys when `resetOnError` is on (`:1060-1062`).
- 11.2.0 `deleteAll()` (`FlutterSecureStorage.java:231-238`) now removes only keys that contain the
  prefix, instead of clearing the whole file (changelog 11.2.0). The pairing keys sit under that prefix,
  so a wipe still removes them.
- `resetOnError` cannot protect the pairing: a decrypt failure leads to a silent wipe and
  `load()` returning null (not paired). That is the failure mode to watch, and it only happens if
  the stored format is not the 10.x default.

## Outcome

**OUTCOME: A. Compatible as-is.** With the default `FlutterSecureStorage()` options, 11.2.0
reads what 10.3.1 wrote: same preferences file and key prefix, same Keystore alias,
same RSA-OAEP wrapped AES key, same AES-GCM cipher, and the 10.x algorithm markers
equal the 11.x defaults, so no re-encryption or reset path runs. No `AndroidOptions`
are needed in step 4; `SecurePairingStore` stays `const FlutterSecureStorage()`.

Scope of that claim, stated plainly:

1. It holds for data that has been opened at least once under 10.x. The companion app moved to
   `^10.3.1` in `247ff6e7` (2026-06-07, "16 KB page alignment") and was on `^9.2.4`
   before it (`e3c94198`, 2026-06-06). `SecurePairingStore.load()` runs at launch, so a
   10.x build migrates a 9.x pairing on first start.
2. An install that goes from a 9.x build straight to an 11.x build, never launching a 10.x build,
   would have no markers (or `RSA_ECB_PKCS1Padding`/`AES_CBC_PKCS7Padding` markers). 11.x treats it as
   current defaults, fails to decrypt, and `resetOnError` wipes it. The user sees "not paired" and must
   re-pair. This is the one data-loss path; it is bounded to installs that skipped every 10.x release of
   the app. Today's app is 1.16.0 and the 10.x pin has shipped since June 2026.
3. The package ships `FlutterSecureStorage().checkUpgradeStatus()` (11.1.0, `UpgradeInspector.java`) that reports
   this case (`legacyDataUnreadable`, reason `removedCipher` / `missingAlgorithmMarkers`). Wiring it into the
   app is out of scope for this chain.

## Backup and restore hazard (pre-existing, not fixed here)

`apps/android/android/app/src/main/AndroidManifest.xml:15-19` sets no `android:allowBackup` and no
`android:dataExtractionRules`, so Android's default (auto backup enabled) applies and the `FlutterSecureStorage`
SharedPreferences file may be restored to a new device. The RSA key lives in the Android Keystore and is not
restored, so the restored ciphertext cannot be decrypted; `resetOnError` then wipes it and the app asks to
pair again. This is the same under 10.x and 11.x and is not affected by this bump.

## What stays unproven without a device

A Dart test cannot exercise the Android Keystore, so the install-over on a real or emulated phone is recorded as an
on-box acceptance row (step 6 of this chain). The evidence above is a source comparison of the two published
packages, not an execution of either.
