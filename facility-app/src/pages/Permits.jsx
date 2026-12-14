import { useEffect, useMemo, useState } from 'react'
import { db } from '../lib/db'
import { useIsAdmin } from '../lib/useIsAdmin'
import { useToast } from '../context/ToastContext'
import { buildPermitPdf, buildPermitZip, safe } from '../lib/permitPdf'
import PushToggle from '../components/PushToggle'

// Vendor work permit applications submitted from /vendor-permit.html.
// Staff can read them, download the uploaded documents and set a status.
const STATUSES = ['New', 'Keyed in', 'Reviewing', 'Approved', 'Rejected', 'Closed']
const OVER_ONE_MONTH = 'Over 1 month'
const kb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB')
const when = (s) => (s ? new Date(s).toLocaleString('en-MY', { dateStyle: 'medium', timeStyle: 'short' }) : '')

function isOverOneMonth(s) {
  if (!s) return false
  const created = new Date(s)
  if (Number.isNaN(created.getTime())) return false
  const cutoff = new Date()
  cutoff.setMonth(cutoff.getMonth() - 1)
  return created < cutoff
}

function ageDays(s) {
  if (!s) return 0
  const created = new Date(s)
  if (Number.isNaN(created.getTime())) return 0
  return Math.max(0, Math.floor((Date.now() - created.getTime()) / 86400000))
}

// Status badge: one fixed size for every status, always one line tall,
// pinned to the top-right of the card no matter how long the title is.
const BADGE_STYLE = {
  cursor: 'default',
  alignSelf: 'flex-start',
  flex: '0 0 auto',
  boxSizing: 'border-box',
  width: 88,
  height: 26,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: '0 6px',
  fontSize: 12,
  fontWeight: 600,
  lineHeight: 1,
  whiteSpace: 'nowrap',
  border: '1px solid transparent',
}

const STATUS_COLORS = {
  New: { background: 'var(--blue)', color: '#fff', borderColor: 'var(--blue)' },
  'Keyed in': { background: 'var(--blue-tint)', color: 'var(--blue)', borderColor: '#bfdbfe' },
  Reviewing: { background: 'var(--warning-tint)', color: 'var(--warning)', borderColor: '#fde68a' },
  Approved: { background: 'var(--success-tint)', color: 'var(--success)', borderColor: '#bbf7d0' },
  Rejected: { background: 'var(--danger-tint)', color: 'var(--danger)', borderColor: '#fecaca' },
  Closed: { background: 'var(--surface)', color: 'var(--text-secondary)', borderColor: 'var(--border-strong)' },
}

const FLAG_BADGE_STYLE = {
  ...BADGE_STYLE,
  width: 'auto',
  gap: 4,
  padding: '0 8px',
  background: 'var(--danger-tint)',
  color: 'var(--danger)',
  borderColor: 'var(--danger)',
}

async function fetchFileBlob(file) {
  const { data: { session } } = await db.auth.getSession()
  const res = await fetch('/files/permits/' + file.key.split('/').map(encodeURIComponent).join('/'), { headers: { Authorization: `Bearer ${session?.access_token}` } })
  if (!res.ok) throw new Error(res.status === 404 ? `${file.label}: file not found.` : `Could not download ${file.label} (${res.status}).`)
  let blob = await res.blob()
  const head = async (b, n) => new Uint8Array(await b.slice(0, n).arrayBuffer())
  // Files the vendor's browser zipped (gzip) are unzipped here. If a browser already unzipped one, it is left alone.
  if (file.encoding === 'gzip') {
    const h = await head(blob, 2)
    if (h[0] === 0x1f && h[1] === 0x8b) {
      if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot open compressed files. Please use a newer Chrome or Edge.')
      blob = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).blob()
    }
  }
  // Size check: after unzipping, the file must be exactly the size the vendor's browser reported;
  // a plain file must be exactly the size the server stored. Anything else means a damaged download.
  const want = file.encoding === 'gzip' ? file.origSize : file.size
  if (want && blob.size !== want) throw new Error(`${file.label}: "${file.name}" came through damaged (expected ${want} bytes, got ${blob.size}). Please try again; if it repeats, ask the vendor to submit that file again.`)
  // Make sure the file really is what its name says (an error page saved as a PDF would look "corrupted").
  const ext = String(file.name).split('.').pop().toLowerCase()
  const h = await head(blob, 4), at = (...b) => b.every((v, i) => h[i] === v)
  const ok = { pdf: at(0x25, 0x50, 0x44, 0x46), docx: at(0x50, 0x4b), xlsx: at(0x50, 0x4b), doc: at(0xd0, 0xcf, 0x11, 0xe0), xls: at(0xd0, 0xcf, 0x11, 0xe0), jpg: at(0xff, 0xd8, 0xff), jpeg: at(0xff, 0xd8, 0xff), png: at(0x89, 0x50, 0x4e, 0x47) }[ext]
  if (ok === false) throw new Error(`${file.label}: "${file.name}" did not download correctly (it is not a valid .${ext} file). Please try again.`)
  return new Blob([blob], { type: file.type || 'application/octet-stream' })
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url; a.download = name
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 120000)
}
const fetchBlobSafe = fetchFileBlob
const downloadFile = async (file) => saveBlob(await fetchFileBlob(file), file.name)

function Row({ label, value }) {
  if (!value) return null
  return <p style={{ margin: '2px 0', fontSize: 13 }}><b>{label}:</b> {value}</p>
}

export default function Permits() {
  const isAdmin = useIsAdmin()
  const toast = useToast()
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [open, setOpen] = useState(null)
  const [filter, setFilter] = useState('All')
  const [search, setSearch] = useState('')
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)

  async function load() {
    setLoading(true)
    const { data, error } = await db.from('permits').select('*').order('created_at', { ascending: false })
    if (error) { setMsg(error.message); toast.error(error.message) }
    setRows(data || [])
    setLoading(false)
  }
  useEffect(() => { load() }, [])

  const overdueRows = useMemo(() => rows.filter((r) => isOverOneMonth(r.created_at)), [rows])
  const overdueCount = overdueRows.length

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase()
    return rows.filter((r) => {
      const matchesFilter = filter === 'All' || (filter === OVER_ONE_MONTH ? isOverOneMonth(r.created_at) : r.status === filter)
      const matchesSearch = !q || [r.ref, r.title, r.requestor_company, r.requestor_name, r.plant, r.data?.host?.name, r.data?.host?.email].some((v) => String(v || '').toLowerCase().includes(q))
      return matchesFilter && matchesSearch
    })
  }, [rows, filter, search])

  async function copyLink() {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(link)
      } else {
        const ta = document.createElement('textarea')
        ta.value = link
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        ta.remove()
      }
      toast.success('Vendor application link copied.')
    } catch {
      toast.error('Could not copy link. Please copy it manually.')
    }
  }

  async function setStatus(r, status) {
    setBusy(true); setMsg('')
    const { error } = await db.rpc('permit_set_status', { id: r.id, status })
    setBusy(false)
    if (error) {
      setMsg(error.message)
      toast.error(error.message)
    } else {
      setRows((all) => all.map((x) => (x.id === r.id ? { ...x, status } : x)))
      toast.success(`${r.ref} marked as ${status}.`)
    }
  }
  async function remove(r) {
    if (!window.confirm(`Delete application ${r.ref} and its uploaded files? This cannot be undone.`)) return
    setBusy(true); setMsg('')
    const { error } = await db.rpc('permit_delete', { id: r.id })
    setBusy(false)
    if (error) {
      setMsg(error.message)
      toast.error(error.message)
    } else {
      setOpen(null)
      toast.success(`Deleted ${r.ref}.`)
      load()
    }
  }
  async function removeAllOverdue() {
    if (!overdueRows.length) return
    if (!window.confirm(`Delete all ${overdueRows.length} application(s) older than 1 month and their uploaded files? This cannot be undone.`)) return
    setBusy(true); setMsg('')
    let deleted = 0
    const failed = []
    for (const r of overdueRows) {
      const { error } = await db.rpc('permit_delete', { id: r.id })
      if (error) failed.push(r.ref)
      else deleted++
    }
    setBusy(false)
    if (failed.length) {
      const errText = `Deleted ${deleted}, but failed to delete: ${failed.join(', ')}.`
      setMsg(errText)
      toast.error(errText)
    } else {
      toast.success(`Deleted ${deleted} application(s) older than 1 month.`)
    }
    setOpen(null)
    load()
  }
  async function get(f) {
    setMsg('')
    try { await downloadFile(f) } catch (e) { setMsg(e.message); toast.error(e.message) }
  }
  async function getPdf(r) {
    setBusy(true); setMsg('')
    try {
      saveBlob(await buildPermitPdf(r), `${safe(r.ref)}_Application.pdf`)
      toast.success(`Downloaded ${r.ref} PDF.`)
    } catch (e) {
      const errText = 'Could not create the PDF: ' + e.message
      setMsg(errText)
      toast.error(errText)
    }
    setBusy(false)
  }
  async function getZip(r) {
    setBusy(true); setMsg('')
    try {
      const blob = await buildPermitZip(r, fetchBlobSafe, (i, n) => setMsg(`Adding document ${i} of ${n}…`))
      saveBlob(blob, `${safe(r.ref)}_${safe(r.requestor_company)}.zip`)
      const okText = `ZIP ready: application PDF + ${(r.files || []).length} document(s), ${kb(blob.size)}.`
      setMsg(okText + ' If it will not open, tell the developer the size shown here.')
      toast.success(okText)
    } catch (e) {
      const errText = 'Could not create the ZIP: ' + e.message
      setMsg(errText)
      toast.error(errText)
    }
    setBusy(false)
  }

  const link = `${location.origin}/vendor-permit.html`

  return (
    <div className="screen">
      <p className="page-title">Vendor work permits</p>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '0 0 8px' }}>
        <p className="page-sub" style={{ margin: 0, overflowWrap: 'anywhere' }}>
          Vendor link: <a href="/vendor-permit.html" target="_blank" rel="noreferrer">{link}</a>
        </p>
        <button type="button" className="btn-secondary" style={{ width: 'auto', minHeight: 32, padding: '4px 10px', fontSize: 12.5 }} onClick={copyLink}>
          <i className="ti ti-copy" aria-hidden="true" />Copy link
        </button>
      </div>
      <PushToggle />
      <input type="search" placeholder="Search reference, company, title…" value={search} onChange={(e) => setSearch(e.target.value)} style={{ marginBottom: 8 }} />
      <div className="chip-row">
        {['All', ...STATUSES].map((s) => (
          <button key={s} type="button" className={'chip' + (filter === s ? ' active' : '')} onClick={() => setFilter(s)}>
            {s}{s !== 'All' ? ` (${rows.filter((r) => r.status === s).length})` : ` (${rows.length})`}
          </button>
        ))}
        <button
          type="button"
          className={'chip' + (filter === OVER_ONE_MONTH ? ' active' : '')}
          style={filter === OVER_ONE_MONTH
            ? { background: 'var(--danger)', borderColor: 'var(--danger)', color: '#fff' }
            : overdueCount > 0 ? { color: 'var(--danger)', borderColor: 'var(--danger)' } : undefined}
          onClick={() => setFilter(OVER_ONE_MONTH)}
        >
          <i className="ti ti-flag-filled" aria-hidden="true" style={{ marginRight: 4 }} />
          {OVER_ONE_MONTH} ({overdueCount})
        </button>
      </div>
      {overdueCount > 0 && (
        <div className="banner-danger" role="status" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: '1 1 220px' }}>
            <i className="ti ti-flag-filled" aria-hidden="true" />
            <span>
              <b>{overdueCount} application{overdueCount > 1 ? 's are' : ' is'} over 1 month old.</b>{' '}
              Advised to delete {isAdmin ? 'after downloading any needed documents.' : '— please ask an Admin to delete them.'}
            </span>
          </span>
          {isAdmin && (
            <button
              type="button"
              className="btn-secondary"
              style={{ width: 'auto', minHeight: 34, padding: '5px 12px', fontSize: 12.5, color: '#fff', background: 'var(--danger)', borderColor: 'var(--danger)' }}
              disabled={busy}
              onClick={removeAllOverdue}
            >
              <i className="ti ti-trash" aria-hidden="true" />Delete all &gt; 1 month ({overdueCount})
            </button>
          )}
        </div>
      )}
      {msg && <p className="error-text" role="alert">{msg}</p>}
      {loading ? <p className="center-msg">Loading…</p> : shown.length === 0 ? <p className="center-msg">No applications found.</p> : (
        <div className="card-grid">
          {shown.map((r) => {
            const d = r.data || {}
            const isOpen = open === r.id
            const overdue = isOverOneMonth(r.created_at)
            const days = overdue ? ageDays(r.created_at) : 0
            const badgeStyle = { ...BADGE_STYLE, ...(STATUS_COLORS[r.status] || STATUS_COLORS.Closed) }
            return (
              <div key={r.id} className="card" style={{ cursor: 'default', borderColor: overdue ? 'var(--danger)' : undefined }}>
                <button type="button" onClick={() => setOpen(isOpen ? null : r.id)} style={{ all: 'unset', cursor: 'pointer', display: 'block', width: '100%' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                    <b style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{r.title}</b>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0, alignItems: 'center' }}>
                      {overdue && (
                        <span className="chip" style={FLAG_BADGE_STYLE} title={`Submitted ${days} days ago — advised to delete`}>
                          <i className="ti ti-flag-filled" aria-hidden="true" />&gt; 1 month
                        </span>
                      )}
                      <span className="chip" style={badgeStyle}>{r.status}</span>
                    </div>
                  </div>
                  <p style={{ margin: '3px 0 0', fontSize: 12.5 }}>{r.requestor_company} · {r.plant} · {r.request_type} · {r.total_workers} workers</p>
                  <p style={{ margin: '2px 0 0', fontSize: 12, opacity: 0.7 }}>
                    {r.ref} · {when(r.created_at)}
                    {overdue && <span style={{ color: 'var(--danger)', fontWeight: 600 }}> · {days}d old (advised to delete)</span>}
                  </p>
                </button>
                {isOpen && (
                  <div style={{ marginTop: 10, borderTop: '1px solid var(--border)', paddingTop: 8 }}>
                    {overdue && (
                      <div className="banner-danger" style={{ alignItems: 'center', margin: '0 0 10px' }}>
                        <i className="ti ti-flag-filled" aria-hidden="true" />
                        <span>
                          <b>Over 1 month old ({days} days):</b> Advised to delete this application
                          {isAdmin ? ' after downloading any required documents.' : ' — please ask an Admin to delete it.'}
                        </span>
                      </div>
                    )}
                    <Row label="Requestor" value={`${r.requestor_name} (${r.requestor_position}) · ${r.requestor_contact}`} />
                    <Row label="Host (Part A)" value={d.host?.name ? `${d.host.name} · ${d.host.email}${d.host.phone ? ' · ' + d.host.phone : ''}` : ''} />
                    <Row label="Work" value={r.description} />
                    <Row label="Dates" value={`${r.start_date} to ${r.target_date}`} />
                    <Row label="Category" value={r.work_category} />
                    {(d.locations?.length ? d.locations : r.work_location ? [{ area: r.work_location, specific: '' }] : []).map((l) => (
                      <Row key={l.area} label={l.area} value={l.specific || '(no specific location given)'} />
                    ))}
                    <Row label="PO number" value={r.po_number} />
                    <Row label="Permits" value={r.permit_types} />
                    <Row label="Machines" value={(d.machines || []).map((x) => `${x.name} ×${x.qty}`).join(', ')} />
                    <Row label="Equipment" value={(d.equipment || []).map((x) => `${x.name} ×${x.qty}`).join(', ')} />
                    <Row label="Chemicals" value={(d.chemicals || []).map((x) => `${x.name} (${x.qty})`).join(', ')} />
                    <Row label="Maincon safety" value={d.mainconSafety?.name ? `${d.mainconSafety.name} · ${d.mainconSafety.company} · DOSH ${d.mainconSafety.dosh}` : ''} />
                    <Row label="Sub-contractors" value={(d.subcontractors || []).map((x) => `${x.company} / ${x.safetyName} / DOSH ${x.dosh}`).join('; ')} />
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '10px 0 4px' }}>
                      <button type="button" className="btn-primary" style={{ width: 'auto', padding: '8px 14px' }} disabled={busy} onClick={() => getZip(r)}>
                        <i className="ti ti-file-zip" aria-hidden="true" />Download ZIP (application PDF + documents)
                      </button>
                      <button type="button" className="btn-secondary" style={{ width: 'auto', padding: '8px 14px' }} disabled={busy} onClick={() => getPdf(r)}>
                        <i className="ti ti-file-type-pdf" aria-hidden="true" />Application PDF only
                      </button>
                    </div>
                    <p style={{ margin: '10px 0 4px', fontWeight: 700, fontSize: 13 }}>Documents</p>
                    {(r.files || []).map((f) => (
                      <button key={f.key} type="button" className="btn-secondary" style={{ width: 'auto', padding: '6px 12px', margin: '0 6px 6px 0' }} onClick={() => get(f)}>
                        <i className="ti ti-download" aria-hidden="true" />{f.label}: {f.name} <span style={{ opacity: 0.6 }}>({kb(f.size)}{f.encoding === 'gzip' ? ', zipped' : ''})</span>
                      </button>
                    ))}
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
                      <label style={{ fontSize: 13 }}>Status{' '}
                        <select value={r.status} disabled={busy} onChange={(e) => setStatus(r, e.target.value)} style={{ width: 'auto' }}>
                          {STATUSES.map((s) => <option key={s}>{s}</option>)}
                        </select>
                      </label>
                      {isAdmin && (
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{
                            width: 'auto',
                            padding: '6px 12px',
                            color: 'var(--danger)',
                            background: overdue ? 'var(--danger-tint)' : undefined,
                            borderColor: overdue ? 'var(--danger)' : undefined,
                          }}
                          disabled={busy}
                          onClick={() => remove(r)}
                        >
                          <i className="ti ti-trash" aria-hidden="true" />Delete
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
