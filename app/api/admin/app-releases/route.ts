import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { isAdminEmail, logAuditAction } from "@/lib/admin"

const BUCKET = "app-releases"

async function getAdmin() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user || !isAdminEmail(user.email)) return null
  return user
}

async function ensureBucket(db: ReturnType<typeof createAdminClient>) {
  const { data: buckets, error } = await db.storage.listBuckets()
  if (error) return error
  if (!buckets?.some((b) => b.name === BUCKET)) {
    const { error: createError } = await db.storage.createBucket(BUCKET, { public: true })
    if (createError && !/already exists/i.test(createError.message)) return createError
  }
  return null
}

function isHttpUrl(value: string) {
  try {
    const url = new URL(value)
    return url.protocol === "https:" || url.protocol === "http:"
  } catch {
    return false
  }
}

export async function GET() {
  const admin = await getAdmin()
  if (!admin) return NextResponse.json({ error: "Forbidden" }, { status: 403 })

  const db = createAdminClient()
  const { data, error } = await db
    .from("app_releases")
    .select("*")
    .order("version_code", { ascending: false })
    .limit(100)

  if (error) {
    if (error.code === "42P01") {
      return NextResponse.json({
        releases: [],
        setupRequired: true,
        error: "Table app_releases is missing. Run supabase/migrations/add_app_releases.sql in Supabase.",
      })
    }
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ releases: data ?? [], bucket: BUCKET })
}

export async function POST(req: NextRequest) {
  const adminUser = await getAdmin()
  if (!adminUser || !adminUser.email) return NextResponse.json({ error: "Forbidden" }, { status: 403 })

  const body = await req.json().catch(() => ({}))
  const db = createAdminClient()

  // 1. Ask for a signed upload URL. The browser uploads the APK straight to
  //    storage, so large files never pass through a serverless body limit.
  if (body.action === "upload-url") {
    const fileName = typeof body.fileName === "string" ? body.fileName.trim() : ""
    if (!fileName) return NextResponse.json({ error: "fileName is required" }, { status: 400 })

    const bucketError = await ensureBucket(db)
    if (bucketError) return NextResponse.json({ error: bucketError.message }, { status: 500 })

    const safeName = fileName.replace(/[^\w.-]+/g, "-").slice(-80)
    const versionCode = Number.parseInt(String(body.versionCode ?? ""), 10)
    const prefix = Number.isFinite(versionCode) && versionCode > 0 ? `v${versionCode}` : "draft"
    const path = `android/${prefix}-${Date.now()}-${safeName}`

    const { data, error } = await db.storage.from(BUCKET).createSignedUploadUrl(path)
    if (error || !data) {
      return NextResponse.json({ error: error?.message ?? "Could not create upload URL" }, { status: 500 })
    }

    const { data: publicUrlData } = db.storage.from(BUCKET).getPublicUrl(path)

    return NextResponse.json({
      ok: true,
      bucket: BUCKET,
      path,
      token: data.token,
      signedUrl: data.signedUrl,
      publicUrl: publicUrlData.publicUrl,
    })
  }

  // 2. Save the release metadata once the file is in storage (or when an
  //    admin points at an APK hosted somewhere else).
  if (body.action === "create") {
    const versionCode = Number.parseInt(String(body.version_code ?? ""), 10)
    const versionName = typeof body.version_name === "string" ? body.version_name.trim() : ""
    const downloadUrl = typeof body.download_url === "string" ? body.download_url.trim() : ""
    const minSupported = Number.parseInt(String(body.min_supported_version_code ?? "0"), 10)
    const fileSize = Number.parseInt(String(body.file_size ?? ""), 10)

    if (!Number.isFinite(versionCode) || versionCode <= 0) {
      return NextResponse.json({ error: "version_code must be a positive integer" }, { status: 400 })
    }
    if (!versionName) return NextResponse.json({ error: "version_name is required" }, { status: 400 })
    if (!downloadUrl || !isHttpUrl(downloadUrl)) {
      return NextResponse.json({ error: "A valid download_url is required" }, { status: 400 })
    }

    const { data, error } = await db
      .from("app_releases")
      .insert({
        platform: body.platform === "ios" ? "ios" : "android",
        version_code: versionCode,
        version_name: versionName,
        changelog: typeof body.changelog === "string" ? body.changelog.trim() : null,
        download_url: downloadUrl,
        file_size: Number.isFinite(fileSize) && fileSize > 0 ? fileSize : null,
        is_mandatory: Boolean(body.is_mandatory),
        min_supported_version_code: Number.isFinite(minSupported) && minSupported > 0 ? minSupported : 0,
        is_published: body.is_published === false ? false : true,
        created_by: adminUser.id,
      })
      .select()
      .single()

    if (error) {
      if (error.code === "42P01") {
        return NextResponse.json(
          { error: "Table app_releases is missing. Run supabase/migrations/add_app_releases.sql in Supabase." },
          { status: 500 },
        )
      }
      if (error.code === "23505") {
        return NextResponse.json({ error: `Version code ${versionCode} already exists.` }, { status: 409 })
      }
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    await logAuditAction({
      adminId: adminUser.id,
      adminEmail: adminUser.email,
      action: "create_app_release",
      targetType: "app_release",
      targetId: data?.id,
      details: { version_code: versionCode, version_name: versionName, download_url: downloadUrl },
      ipAddress: req.headers.get("x-forwarded-for") ?? undefined,
    })

    return NextResponse.json({ ok: true, release: data })
  }

  // 3. Publish / hide a release. The app always reads the highest published
  //    version code, so hiding one rolls clients back to the previous release.
  if (body.action === "toggle") {
    const id = typeof body.id === "string" ? body.id : ""
    if (!id) return NextResponse.json({ error: "id is required" }, { status: 400 })

    const { data, error } = await db
      .from("app_releases")
      .update({ is_published: Boolean(body.is_published) })
      .eq("id", id)
      .select()
      .single()

    if (error) return NextResponse.json({ error: error.message }, { status: 500 })

    await logAuditAction({
      adminId: adminUser.id,
      adminEmail: adminUser.email,
      action: body.is_published ? "publish_app_release" : "unpublish_app_release",
      targetType: "app_release",
      targetId: id,
      details: { version_code: data?.version_code },
      ipAddress: req.headers.get("x-forwarded-for") ?? undefined,
    })

    return NextResponse.json({ ok: true, release: data })
  }

  // 4. Delete a release row and, when the APK lives in our bucket, the file.
  if (body.action === "delete") {
    const id = typeof body.id === "string" ? body.id : ""
    if (!id) return NextResponse.json({ error: "id is required" }, { status: 400 })

    const { data: existing } = await db.from("app_releases").select("*").eq("id", id).maybeSingle()
    const { error } = await db.from("app_releases").delete().eq("id", id)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })

    const marker = `/storage/v1/object/public/${BUCKET}/`
    if (existing?.download_url?.includes(marker)) {
      const path = decodeURIComponent(existing.download_url.split(marker)[1] ?? "")
      if (path) await db.storage.from(BUCKET).remove([path])
    }

    await logAuditAction({
      adminId: adminUser.id,
      adminEmail: adminUser.email,
      action: "delete_app_release",
      targetType: "app_release",
      targetId: id,
      details: { version_code: existing?.version_code },
      ipAddress: req.headers.get("x-forwarded-for") ?? undefined,
    })

    return NextResponse.json({ ok: true })
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 })
}
