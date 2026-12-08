import { NextRequest, NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"

/**
 * Public update check used by the ShoppieApp mobile client.
 *
 *   GET /api/app/version?versionCode=12
 *
 * - versionCode is the version code currently installed on the device.
 * - The newest published release is compared against it.
 * - updateAvailable: a newer published release exists.
 * - forceUpdate:   the release is mandatory for everyone, or the installed
 *                  version is below the release's min_supported_version_code.
 *
 * Responses are never cached so a freshly published release is seen at once.
 */

export const dynamic = "force-dynamic"

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
}

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { ...CORS_HEADERS, "Cache-Control": "no-store, max-age=0" },
  })
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS })
}

export async function GET(req: NextRequest) {
  const params = new URL(req.url).searchParams
  const raw = params.get("versionCode") ?? params.get("currentVersionCode") ?? params.get("version_code")
  const parsed = Number.parseInt(raw ?? "", 10)
  const currentVersionCode = Number.isFinite(parsed) && parsed > 0 ? parsed : null

  const db = createAdminClient()
  const { data, error } = await db
    .from("app_releases")
    .select(
      "version_code, version_name, changelog, download_url, file_size, is_mandatory, min_supported_version_code",
    )
    .eq("platform", "android")
    .eq("is_published", true)
    .order("version_code", { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) {
    if (error.code === "42P01") {
      return json(
        { error: "app_releases table is missing. Run supabase/migrations/add_app_releases.sql in Supabase." },
        503,
      )
    }
    return json({ error: error.message }, 500)
  }

  if (!data) {
    return json({
      updateAvailable: false,
      forceUpdate: false,
      currentVersionCode,
      versionCode: null,
      versionName: null,
      downloadUrl: null,
      changelog: null,
      fileSize: null,
      minSupportedVersionCode: null,
    })
  }

  const latestVersionCode = Number(data.version_code)
  const minSupportedVersionCode = Number(data.min_supported_version_code ?? 0)
  const updateAvailable = currentVersionCode === null ? true : latestVersionCode > currentVersionCode
  const belowMinimum = currentVersionCode !== null && currentVersionCode < minSupportedVersionCode
  const forceUpdate = updateAvailable && (Boolean(data.is_mandatory) || belowMinimum)

  return json({
    updateAvailable,
    forceUpdate,
    currentVersionCode,
    minSupportedVersionCode,
    versionCode: latestVersionCode,
    versionName: data.version_name,
    downloadUrl: data.download_url,
    changelog: data.changelog ?? null,
    fileSize: data.file_size === null ? null : Number(data.file_size),
  })
}
