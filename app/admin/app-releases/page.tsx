"use client"

import { useEffect, useRef, useState } from "react"
import {
  Smartphone, Upload, RefreshCw, Trash2, ExternalLink, Copy, CheckCircle2,
  AlertTriangle, Rocket, ShieldAlert, Clock, HardDrive,
} from "lucide-react"
import { useToast } from "@/hooks/use-toast"
import { createClient } from "@/lib/supabase/client"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import { Badge } from "@/components/ui/badge"

interface Release {
  id: string
  platform: string
  version_code: number
  version_name: string
  changelog: string | null
  download_url: string
  file_size: number | null
  is_mandatory: boolean
  min_supported_version_code: number
  is_published: boolean
  created_at: string
}

const APK_BUCKET = "app-releases"

function formatSize(bytes: number | null) {
  if (!bytes || bytes <= 0) return "—"
  const mb = bytes / (1024 * 1024)
  if (mb >= 1) return `${mb.toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

export default function AdminAppReleasesPage() {
  const [releases, setReleases] = useState<Release[]>([])
  const [loading, setLoading] = useState(true)
  const [publishing, setPublishing] = useState(false)
  const [phase, setPhase] = useState<string>("")
  const [setupError, setSetupError] = useState<string | null>(null)
  const [endpoint, setEndpoint] = useState("/api/app/version")
  const [file, setFile] = useState<File | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const [form, setForm] = useState({
    version_name: "",
    version_code: "",
    changelog: "",
    download_url: "",
    min_supported_version_code: "0",
    is_mandatory: false,
  })
  const { toast } = useToast()

  useEffect(() => {
    setEndpoint(`${window.location.origin}/api/app/version`)
  }, [])

  async function load() {
    setLoading(true)
    const r = await fetch("/api/admin/app-releases")
    const d = await r.json()
    const list: Release[] = d.releases ?? []
    setReleases(list)
    setSetupError(d.setupRequired ? d.error : null)
    setLoading(false)
    setForm((f) => {
      if (f.version_code) return f
      const highest = list.reduce((max, r) => Math.max(max, Number(r.version_code) || 0), 0)
      return { ...f, version_code: String(highest + 1) }
    })
  }

  useEffect(() => { load() }, [])

  async function handlePublish() {
    const versionCode = Number.parseInt(form.version_code, 10)
    const downloadUrl = form.download_url.trim()

    if (!Number.isFinite(versionCode) || versionCode <= 0) {
      toast({ title: "Invalid version code", description: "Use a positive integer, e.g. 12", variant: "destructive" })
      return
    }
    if (!form.version_name.trim()) {
      toast({ title: "Version name required", description: "e.g. 1.2.0", variant: "destructive" })
      return
    }
    if (!file && !downloadUrl) {
      toast({ title: "Add the APK", description: "Choose an .apk file or paste a direct download URL", variant: "destructive" })
      return
    }

    setPublishing(true)
    try {
      let finalUrl = downloadUrl
      let fileSize: number | null = null

      if (file) {
        setPhase("Preparing upload…")
        const urlRes = await fetch("/api/admin/app-releases", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "upload-url", fileName: file.name, versionCode }),
        })
        const urlData = await urlRes.json()
        if (!urlRes.ok) throw new Error(urlData.error ?? "Could not prepare the upload")

        setPhase(`Uploading ${file.name} (${formatSize(file.size)})…`)
        const sb = createClient()
        const { error: uploadError } = await sb.storage
          .from(APK_BUCKET)
          .uploadToSignedUrl(urlData.path, urlData.token, file, {
            contentType: "application/vnd.android.package-archive",
            cacheControl: "3600",
          })
        if (uploadError) {
          throw new Error(
            `${uploadError.message} — if the APK is too large for Supabase Storage, increase the bucket file size limit or paste an external download URL instead.`,
          )
        }

        finalUrl = urlData.publicUrl
        fileSize = file.size
      }

      setPhase("Saving release…")
      const createRes = await fetch("/api/admin/app-releases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create",
          version_code: versionCode,
          version_name: form.version_name.trim(),
          changelog: form.changelog,
          download_url: finalUrl,
          file_size: fileSize,
          min_supported_version_code: Number.parseInt(form.min_supported_version_code, 10) || 0,
          is_mandatory: form.is_mandatory,
        }),
      })
      const created = await createRes.json()
      if (!createRes.ok) throw new Error(created.error ?? "Could not save the release")

      toast({ title: "Release published", description: `v${form.version_name} (${versionCode}) is live for the app.` })
      setFile(null)
      if (fileInput.current) fileInput.current.value = ""
      setForm((f) => ({
        version_name: "",
        version_code: String(versionCode + 1),
        changelog: "",
        download_url: "",
        min_supported_version_code: f.min_supported_version_code,
        is_mandatory: false,
      }))
      load()
    } catch (err) {
      toast({
        title: "Publish failed",
        description: err instanceof Error ? err.message : "Something went wrong",
        variant: "destructive",
      })
    } finally {
      setPublishing(false)
      setPhase("")
    }
  }

  async function toggleRelease(release: Release) {
    const r = await fetch("/api/admin/app-releases", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "toggle", id: release.id, is_published: !release.is_published }),
    })
    const d = await r.json()
    if (!r.ok) {
      toast({ title: "Error", description: d.error, variant: "destructive" })
      return
    }
    toast({ title: release.is_published ? "Release hidden" : "Release live" })
    load()
  }

  async function deleteRelease(release: Release) {
    if (!window.confirm(`Delete v${release.version_name} (${release.version_code})? Devices already on it keep working.`)) return
    const r = await fetch("/api/admin/app-releases", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", id: release.id }),
    })
    const d = await r.json()
    if (!r.ok) {
      toast({ title: "Error", description: d.error, variant: "destructive" })
      return
    }
    toast({ title: "Release deleted" })
    load()
  }

  async function copyEndpoint() {
    try {
      await navigator.clipboard.writeText(endpoint)
      toast({ title: "Copied", description: "Check URL copied to clipboard" })
    } catch {
      toast({ title: "Copy failed", description: endpoint, variant: "destructive" })
    }
  }

  const live = releases.filter((r) => r.is_published)
  const latest = live[0]

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-8">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2">
            <Smartphone className="h-6 w-6 text-violet-600" />App Updates
          </h1>
          <p className="text-muted-foreground text-sm mt-1">
            Upload a new APK and the mobile app will offer (or force) the update
          </p>
        </div>
        <button
          onClick={load}
          className="flex items-center gap-1.5 text-sm px-3 py-1.5 rounded-lg border border-border hover:bg-accent transition-colors shrink-0"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />Refresh
        </button>
      </div>

      {setupError && (
        <div className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-900 p-4 text-sm">
          <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
          <span>{setupError}</span>
        </div>
      )}

      {/* Live release summary */}
      <div className="grid sm:grid-cols-3 gap-4">
        <div className="bg-card border border-border rounded-xl p-4">
          <p className="text-xs text-muted-foreground flex items-center gap-1"><Rocket className="h-3.5 w-3.5" />Live version</p>
          <p className="text-xl font-bold mt-1">{latest ? `v${latest.version_name}` : "None"}</p>
          <p className="text-xs text-muted-foreground">{latest ? `versionCode ${latest.version_code}` : "Publish a release below"}</p>
        </div>
        <div className="bg-card border border-border rounded-xl p-4">
          <p className="text-xs text-muted-foreground flex items-center gap-1"><ShieldAlert className="h-3.5 w-3.5" />Update mode</p>
          <p className="text-xl font-bold mt-1">{latest ? (latest.is_mandatory ? "Mandatory" : "Optional") : "—"}</p>
          <p className="text-xs text-muted-foreground">
            {latest ? `Devices below ${latest.min_supported_version_code} are forced` : "—"}
          </p>
        </div>
        <div className="bg-card border border-border rounded-xl p-4">
          <p className="text-xs text-muted-foreground flex items-center gap-1"><HardDrive className="h-3.5 w-3.5" />APK size</p>
          <p className="text-xl font-bold mt-1">{latest ? formatSize(latest.file_size) : "—"}</p>
          <p className="text-xs text-muted-foreground">{live.length} published release{live.length === 1 ? "" : "s"}</p>
        </div>
      </div>

      {/* New release */}
      <div className="bg-card border border-border rounded-xl p-6 space-y-4">
        <h2 className="font-semibold">Publish a New Version</h2>

        <div className="grid sm:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <Label htmlFor="version_name">Version name</Label>
            <Input
              id="version_name"
              placeholder="1.2.0"
              value={form.version_name}
              onChange={(e) => setForm((f) => ({ ...f, version_name: e.target.value }))}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="version_code">Version code</Label>
            <Input
              id="version_code"
              type="number"
              min={1}
              placeholder="12"
              value={form.version_code}
              onChange={(e) => setForm((f) => ({ ...f, version_code: e.target.value }))}
            />
            <p className="text-xs text-muted-foreground">
              Must match <code>versionCode</code> in the APK&apos;s build.gradle and increase with every release.
            </p>
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="apk">APK file</Label>
          <input
            id="apk"
            ref={fileInput}
            type="file"
            accept=".apk,application/vnd.android.package-archive"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            className="block w-full text-sm text-muted-foreground file:mr-3 file:rounded-lg file:border-0 file:bg-violet-600 file:px-4 file:py-2 file:text-sm file:font-medium file:text-white hover:file:bg-violet-700"
          />
          {file && (
            <p className="text-xs text-muted-foreground">
              {file.name} · {formatSize(file.size)}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="download_url">
            Or external download URL <span className="text-muted-foreground font-normal text-xs">(optional if a file is chosen)</span>
          </Label>
          <Input
            id="download_url"
            placeholder="https://example.com/shoppie-1.2.0.apk"
            value={form.download_url}
            onChange={(e) => setForm((f) => ({ ...f, download_url: e.target.value }))}
          />
          <p className="text-xs text-muted-foreground">
            Use this for APKs bigger than the storage limit here (GitHub Releases, your own host, etc.).
          </p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="changelog">What&apos;s new</Label>
          <Textarea
            id="changelog"
            rows={3}
            placeholder={"• Faster checkout\n• Bug fixes"}
            value={form.changelog}
            onChange={(e) => setForm((f) => ({ ...f, changelog: e.target.value }))}
          />
          <p className="text-xs text-muted-foreground">Shown on the update screen inside the app.</p>
        </div>

        <div className="grid sm:grid-cols-2 gap-4 pt-1">
          <div className="flex items-start justify-between gap-3 rounded-lg border border-border p-3">
            <div>
              <p className="text-sm font-medium">Mandatory update</p>
              <p className="text-xs text-muted-foreground">Users cannot dismiss the update screen.</p>
            </div>
            <Switch
              checked={form.is_mandatory}
              onCheckedChange={(v) => setForm((f) => ({ ...f, is_mandatory: v }))}
            />
          </div>
          <div className="space-y-1.5 rounded-lg border border-border p-3">
            <Label htmlFor="min_supported" className="text-sm">Minimum supported version code</Label>
            <Input
              id="min_supported"
              type="number"
              min={0}
              className="h-8"
              value={form.min_supported_version_code}
              onChange={(e) => setForm((f) => ({ ...f, min_supported_version_code: e.target.value }))}
            />
            <p className="text-xs text-muted-foreground">
              Devices older than this are forced to update (0 = only the toggle forces).
            </p>
          </div>
        </div>

        <button
          onClick={handlePublish}
          disabled={publishing}
          className="flex items-center gap-2 px-5 py-2.5 bg-violet-600 hover:bg-violet-700 text-white rounded-lg font-medium text-sm transition-colors disabled:opacity-50"
        >
          {publishing ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
          {publishing ? phase || "Publishing…" : "Publish Update"}
        </button>
      </div>

      {/* Endpoint for the mobile app */}
      <div className="bg-card border border-border rounded-xl p-5 space-y-3">
        <h2 className="font-semibold text-sm flex items-center gap-2">
          <CheckCircle2 className="h-4 w-4 text-green-600" />Update check endpoint (for the mobile app)
        </h2>
        <div className="flex items-center gap-2">
          <code className="flex-1 min-w-0 truncate rounded-lg bg-muted px-3 py-2 text-xs">
            GET {endpoint}?versionCode=&lt;installed version code&gt;
          </code>
          <button
            onClick={copyEndpoint}
            className="p-2 rounded-lg border border-border hover:bg-accent transition-colors shrink-0"
            aria-label="Copy endpoint"
          >
            <Copy className="h-4 w-4" />
          </button>
        </div>
        <p className="text-xs text-muted-foreground">
          Returns <code>updateAvailable</code>, <code>forceUpdate</code>, <code>downloadUrl</code>,{" "}
          <code>versionName</code> and <code>changelog</code>. Publish a release with version code{" "}
          <strong>higher than the installed one</strong> to trigger the update prompt.
        </p>
      </div>

      {/* Releases */}
      <div className="space-y-3">
        <h2 className="font-semibold flex items-center gap-2">
          <span className="w-2 h-2 bg-green-500 rounded-full" />Release History
          <span className="text-sm font-normal text-muted-foreground">({releases.length})</span>
        </h2>

        {loading ? (
          Array.from({ length: 2 }).map((_, i) => (
            <div key={i} className="bg-card border border-border rounded-xl p-4 h-24 animate-pulse" />
          ))
        ) : releases.length === 0 ? (
          <div className="text-center py-8 text-muted-foreground bg-card border border-border rounded-xl text-sm">
            No releases yet — upload the first APK above.
          </div>
        ) : (
          releases.map((release) => (
            <div
              key={release.id}
              className={`bg-card border border-border rounded-xl p-4 ${release.is_published ? "" : "opacity-60"}`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap mb-1">
                    <p className="font-semibold">v{release.version_name}</p>
                    <Badge variant="outline" className="text-xs">code {release.version_code}</Badge>
                    {release.is_published ? (
                      <Badge className="bg-green-100 text-green-700 border-green-200 text-xs">Live</Badge>
                    ) : (
                      <Badge variant="secondary" className="text-xs">Hidden</Badge>
                    )}
                    {release.is_mandatory && (
                      <Badge className="bg-amber-100 text-amber-800 border-amber-200 text-xs">Mandatory</Badge>
                    )}
                    {release.min_supported_version_code > 0 && (
                      <Badge variant="outline" className="text-xs">
                        min code {release.min_supported_version_code}
                      </Badge>
                    )}
                  </div>
                  {release.changelog && (
                    <p className="text-sm text-muted-foreground whitespace-pre-line">{release.changelog}</p>
                  )}
                  <div className="flex items-center gap-3 mt-2 text-xs text-muted-foreground flex-wrap">
                    <span className="flex items-center gap-1">
                      <Clock className="h-3 w-3" />{new Date(release.created_at).toLocaleDateString()}
                    </span>
                    <span className="flex items-center gap-1">
                      <HardDrive className="h-3 w-3" />{formatSize(release.file_size)}
                    </span>
                    <a
                      href={release.download_url}
                      target="_blank"
                      rel="noreferrer"
                      className="flex items-center gap-1 hover:text-foreground transition-colors"
                    >
                      <ExternalLink className="h-3 w-3" />APK
                    </a>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Switch
                    checked={release.is_published}
                    onCheckedChange={() => toggleRelease(release)}
                  />
                  <button
                    onClick={() => deleteRelease(release)}
                    className="p-1.5 rounded hover:bg-destructive/10 hover:text-destructive transition-colors"
                    aria-label="Delete release"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
