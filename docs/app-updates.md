# In-app updates (admin → mobile app)

Admins publish APK releases from **`/admin/app-releases`**. The mobile app asks the
website whether a newer version exists, then downloads and installs it.

Nothing in the app is auto-installed silently — Android requires the user to confirm
the install of an APK, so the flow is: **app checks → shows update screen → user taps
"Update" → app downloads → Android install prompt**. Mandatory releases only remove the
"Later" option.

## 1. One-time backend setup

Run `supabase/migrations/add_app_releases.sql` in the Supabase SQL editor. It creates:

- `app_releases` (metadata, one row per version)
- a public **`app-releases`** storage bucket for uploaded APKs

The admin API also creates the bucket on demand, so the storage statement is optional.
If uploads fail for large APKs, raise the bucket's file size limit in
Supabase → Storage → `app-releases` (or use the "external download URL" field with a
GitHub Release / your own host instead).

## 2. Publish a release (admin)

1. Open **App Updates** in the admin sidebar.
2. Enter the version name (e.g. `1.2.0`) and version code (e.g. `12` — must be the same
   `versionCode` used to build the APK, and higher than the live one).
3. Choose the `.apk` file, or paste a direct download URL.
4. Fill in "What's new" (shown in the app), optional "Mandatory update" and
   "Minimum supported version code".
5. Click **Publish Update**.

Hiding a release (toggle off) makes the app fall back to the previous published one.

## 3. API contract (what the mobile app calls)

### `GET {SITE_URL}/api/app/version?versionCode=<installed version code>`

Public, no auth, never cached. `versionCode` is optional; without it the API answers
`updateAvailable: true` for any published release.

The response is always this flat object, whether or not a release is published.

```json
{
  "updateAvailable": true,
  "forceUpdate": false,
  "currentVersionCode": 11,
  "minSupportedVersionCode": 10,
  "versionCode": 12,
  "versionName": "1.2.0",
  "downloadUrl": "https://<project>.supabase.co/storage/v1/object/public/app-releases/android/v12-...apk",
  "changelog": "• Faster checkout\n• Bug fixes",
  "fileSize": 18432123
}
```

No release published yet → `200` with `updateAvailable: false`, `forceUpdate: false` and
`versionCode`, `versionName`, `downloadUrl`, `changelog`, `fileSize`,
`minSupportedVersionCode` all `null`.
Table missing → `503` with an `error` message (treat as "no update" in the app, but log it).

Rules:

- `updateAvailable` = `versionCode > currentVersionCode`
- `forceUpdate` = `updateAvailable && (is_mandatory || currentVersionCode < minSupportedVersionCode)`

The endpoint only ever returns the **highest version code with `is_published = true`**.

## 4. Android client implementation

Add to `AndroidManifest.xml`:

```xml
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />
```

Add a `FileProvider` (needed to hand the downloaded APK to the system installer):

```xml
<provider
  android:name="androidx.core.content.FileProvider"
  android:authorities="${applicationId}.fileprovider"
  android:exported="false"
  android:grantUriPermissions="true">
  <meta-data
    android:name="android.support.FILE_PROVIDER_PATHS"
    android:resource="@xml/file_paths" />
</provider>
```

`res/xml/file_paths.xml`:

```xml
<paths>
  <external-files-path name="downloads" path="updates/" />
  <files-path name="downloads" path="updates/" />
</paths>
```

Kotlin check (call this on app start and on resume, e.g. from `MainActivity.onResume`
or a splash/startup view model):

```kotlin
data class UpdateInfo(
    val updateAvailable: Boolean,
    val forceUpdate: Boolean,
    val versionCode: Int,
    val versionName: String,
    val downloadUrl: String,
    val changelog: String?,
)

suspend fun checkForUpdate(context: Context): UpdateInfo? = withContext(Dispatchers.IO) {
    val current = PackageManagerCompat.versionCode(context) // PackageInfoCompat.getLongVersionCode()
    val url = "https://<SITE_URL>/api/app/version?versionCode=$current"
    val json = URL(url).openConnection().run {
        (this as HttpURLConnection).connectTimeout = 10_000
        readTimeout = 10_000
        inputStream.bufferedReader().use { it.readText() }
    }
    val obj = JSONObject(json)
    if (!obj.optBoolean("updateAvailable")) return@withContext null
    UpdateInfo(
        updateAvailable = true,
        forceUpdate = obj.optBoolean("forceUpdate"),
        versionCode = obj.optInt("versionCode"),
        versionName = obj.optString("versionName"),
        downloadUrl = obj.optString("downloadUrl"),
        changelog = obj.optString("changelog"),
    )
}
```

Download + install (only after the user taps **Update**):

```kotlin
fun downloadAndInstall(context: Context, info: UpdateInfo) {
    val request = DownloadManager.Request(Uri.parse(info.downloadUrl)).apply {
        setTitle("Shoppie ${info.versionName}")
        setMimeType("application/vnd.android.package-archive")
        setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
        setDestinationInExternalFilesDir(context, Environment.DIRECTORY_DOWNLOADS, "updates/shoppie-${info.versionCode}.apk")
        setAllowedOverMetered(true)
        setAllowedOverRoaming(true)
    }
    val dm = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
    val id = dm.enqueue(request)

    val receiver = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
            if (intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1) != id) return
            ctx.unregisterReceiver(this)
            val uri = dm.getUriForDownloadedFile(id) ?: return
            val file = File(
                ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS),
                "updates/shoppie-${info.versionCode}.apk",
            )
            val contentUri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", file)
            val install = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(contentUri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            ctx.startActivity(install)
        }
    }
    context.registerReceiver(
        receiver,
        IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE),
        Context.RECEIVER_EXPORTED,
    )
}
```

On Android 8+ the user must also allow "Install unknown apps" for the app the first
time; if `packageManager.canRequestPackageInstalls()` is false, send them to
`Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES`.

### Update screen

- Title: "Update available" / "Update required" when `forceUpdate`.
- Body: `changelog`, plus the new version name.
- Buttons: **Update** (always) and **Later** (hidden when `forceUpdate`).
- "Later" should snooze for the session only — the check runs again next launch.
- If the update check fails (no internet), continue without blocking, except when a
  mandatory update was previously detected.

For **Flutter**, the same endpoint works with
[`flutter_install_plugin`](https://pub.dev/packages/flutter_install_plugin) for install;
for **React Native**, use `react-native-blob-util` + `react-native-apk-installer`.
Both must be triggered by the user's tap, exactly like the Kotlin path above.

