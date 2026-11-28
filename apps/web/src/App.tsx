import { ChangeEvent, FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowDownLeft, ArrowLeft, ArrowUpRight, BadgeCheck, Bell, Check, CheckCheck, ChevronDown,
  CircleAlert, Clock3, CloudUpload, FileCheck2, FilePlus2, FileText, Filter, FolderOpen,
  LoaderCircle, MoreHorizontal, Plus, RefreshCw, Search, ShieldCheck, Sparkles, X
} from "lucide-react";

type ReviewStatus = "pending" | "approved" | "corrected";
type ExtractionStatus = "queued" | "extracting" | "extracted" | "failed";

interface DocumentItem {
  id: string;
  type: string;
  title: string;
  created_at?: string;
  version_number: number;
  status: ExtractionStatus;
  pending: number;
  approved: number;
  corrected: number;
  carried_over: number;
  total: number;
  last_error: string | null;
}

interface ValueItem {
  id: string;
  field_name: string;
  field_type: string;
  extracted_value: unknown;
  current_value: unknown;
  evidence: string | null;
  gap_reason: string | null;
  review_status: ReviewStatus;
  reviewed_value: unknown;
  reviewer_note: string | null;
  reviewed_at: string | null;
  carried_over: boolean;
  previous_version_value: unknown;
  previous_review_status: ReviewStatus | null;
  previous_reviewed_value: unknown;
  previous_note: string | null;
}

interface VersionItem {
  id: string;
  version_number: number;
  original_filename: string;
  status: ExtractionStatus;
  last_error: string | null;
  attempts: number;
}

interface Detail {
  document: { id: string; type: string; title: string };
  currentVersion: number;
  version: VersionItem & { parsed_text: string | null };
  versions: VersionItem[];
  values: ValueItem[];
  progress: { pending: number; approved: number; corrected: number; carried_over: number; total: number };
}

interface UploadState {
  title: string;
  type: string;
  file: File | null;
}

async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "The request could not be completed.");
  return body as T;
}

function typeName(type: string): string {
  const labels: Record<string, string> = { invoice: "Invoice", lease: "Lease", market_report: "Market report" };
  return labels[type] || type.replaceAll("_", " ");
}

function fieldName(field: string): string {
  return field.split("_").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

function valueText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "Not found";
  return typeof value === "string" ? value : String(value);
}

function relativeDate(date: string): string {
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return "Recently added";
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(parsed);
}

function StatusPill({ status }: { status: ExtractionStatus }) {
  const labels: Record<ExtractionStatus, string> = {
    queued: "Queued", extracting: "Extracting", extracted: "Ready to review", failed: "Failed"
  };
  const Icon = status === "queued" ? Clock3 : status === "extracting" ? LoaderCircle : status === "failed" ? CircleAlert : FileCheck2;
  return <span className={"status-pill status-" + status}><Icon size={13} className={status === "extracting" ? "spin" : ""} />{labels[status]}</span>;
}

function App() {
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [versionNumber, setVersionNumber] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const [uploadOpen, setUploadOpen] = useState(false);
  const [upload, setUpload] = useState<UploadState>({ title: "", type: "invoice", file: null });
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState("");

  const refreshDocuments = useCallback(async () => {
    try {
      const result = await api<{ documents: DocumentItem[] }>("/api/documents");
      setDocuments(result.documents);
      setLoading(false);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not reach the API.");
      setLoading(false);
    }
  }, []);

  const refreshDetail = useCallback(async () => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    const versionQuery = versionNumber ? "?version=" + versionNumber : "";
    try {
      const result = await api<Detail>("/api/documents/" + selectedId + versionQuery);
      setDetail(result);
      if (versionNumber === null) setVersionNumber(result.currentVersion || null);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load document.");
    }
  }, [selectedId, versionNumber]);

  useEffect(() => {
    void refreshDocuments();
    const timer = setInterval(() => void refreshDocuments(), 3500);
    return () => clearInterval(timer);
  }, [refreshDocuments]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    void refreshDetail();
    const timer = setInterval(() => void refreshDetail(), 3500);
    return () => clearInterval(timer);
  }, [selectedId, refreshDetail]);

  const filteredDocuments = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return documents;
    return documents.filter((document) =>
      document.title.toLowerCase().includes(query) || typeName(document.type).toLowerCase().includes(query)
    );
  }, [documents, search]);

  const needsReview = documents.reduce((count, document) => count + Number(document.pending || 0), 0);
  const readyCount = documents.filter((document) => document.status === "extracted").length;
  const activeCount = documents.filter((document) => document.status === "queued" || document.status === "extracting").length;

  async function reviewValue(value: ValueItem, action: "approve" | "correct", corrected?: string, note?: string) {
    setWorking(true);
    setNotice("");
    try {
      await api("/api/values/" + value.id + "/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, value: corrected, note })
      });
      await Promise.all([refreshDetail(), refreshDocuments()]);
      setNotice(action === "approve" ? "Value approved." : "Correction saved.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not save review.");
    } finally {
      setWorking(false);
    }
  }

  async function retryDocument(version?: number) {
    if (!selectedId) return;
    setWorking(true);
    try {
      const versionQuery = version ? "?version=" + version : "";
      await api("/api/documents/" + selectedId + "/retry" + versionQuery, { method: "POST" });
      await Promise.all([refreshDetail(), refreshDocuments()]);
      setNotice("Extraction queued again.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not retry extraction.");
    } finally {
      setWorking(false);
    }
  }

  async function uploadVersion(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !selectedId) return;
    setWorking(true);
    const form = new FormData();
    form.append("file", file);
    try {
      await api("/api/documents/" + selectedId + "/versions", { method: "POST", body: form });
      setVersionNumber(null);
      await Promise.all([refreshDetail(), refreshDocuments()]);
      setNotice("Version uploaded. Extraction is running in the background.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not upload version.");
    } finally {
      setWorking(false);
    }
  }

  async function submitUpload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!upload.file) {
      setNotice("Choose a PDF before uploading.");
      return;
    }
    setWorking(true);
    const form = new FormData();
    form.append("file", upload.file);
    form.append("type", upload.type);
    form.append("title", upload.title.trim() || upload.file.name.replace(/\.pdf$/i, ""));
    try {
      const result = await api<{ id: string }>("/api/documents", { method: "POST", body: form });
      setUploadOpen(false);
      setUpload({ title: "", type: "invoice", file: null });
      setSelectedId(result.id);
      setVersionNumber(null);
      await refreshDocuments();
      setNotice("Document uploaded. Extraction is running in the background.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not upload document.");
    } finally {
      setWorking(false);
    }
  }

  function openDocument(document: DocumentItem) {
    setVersionNumber(null);
    setSelectedId(document.id);
    setNotice("");
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand-lockup">
          <div className="brand-mark"><span></span><span></span><span></span><span></span></div>
          <div><div className="brand-name">LOMI <span>LABS</span></div><div className="brand-product">FILE ROOM <i>v1.0</i></div></div>
        </div>
        <div className="workspace-switch"><div className="workspace-avatar">L</div><div className="workspace-copy"><b>Lomi Workspace</b><span>Document operations</span></div><ChevronDown size={15} /></div>
        <div className="side-label">WORKSPACE</div>
        <nav className="side-nav">
          <button className={!selectedId ? "nav-item selected" : "nav-item"} onClick={() => { setSelectedId(null); setVersionNumber(null); }}><FolderOpen size={17} /><span>All documents</span><em>{documents.length.toString().padStart(2, "0")}</em></button>
          <button className="nav-item" onClick={() => setSearch("invoice")}><FileText size={17} /><span>Invoices</span><em>{documents.filter((item) => item.type === "invoice").length.toString().padStart(2, "0")}</em></button>
          <button className="nav-item" onClick={() => setSearch("lease")}><FileText size={17} /><span>Leases</span><em>{documents.filter((item) => item.type === "lease").length.toString().padStart(2, "0")}</em></button>
          <button className="nav-item" onClick={() => setSearch("market report")}><FileText size={17} /><span>Market reports</span><em>{documents.filter((item) => item.type === "market_report").length.toString().padStart(2, "0")}</em></button>
        </nav>
        <div className="sidebar-bottom">
          <div className="queue-card"><div className="queue-card-top"><span className="live-dot"></span><span>EXTRACTION QUEUE</span><MoreHorizontal size={16} /></div><div className="queue-count">{activeCount.toString().padStart(2, "0")} <small>in progress</small></div><div className="queue-track"><span style={{ width: activeCount ? "58%" : "0%" }} /></div><div className="queue-foot"><span>Worker status</span><b>Operational</b></div></div>
          <div className="profile-row"><div className="profile-avatar">LD</div><div className="profile-copy"><b>Reviewer</b><span>Workspace member</span></div><MoreHorizontal size={18} /></div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumb"><span>Workspace</span><span className="crumb-slash">/</span><b>{selectedId ? "Document review" : "Documents"}</b></div>
          <div className="top-actions"><span className="utc-stamp"><span></span> SYSTEM ONLINE</span><button className="icon-button" aria-label="Notifications"><Bell size={17} /><i></i></button><div className="top-avatar">LD</div></div>
        </header>

        {notice && <div className="notice-bar"><span>{notice}</span><button onClick={() => setNotice("")} aria-label="Dismiss notice"><X size={15} /></button></div>}

        {selectedId && detail ? (
          <DocumentReview
            detail={detail}
            versionNumber={versionNumber || detail.currentVersion}
            working={working}
            onBack={() => { setSelectedId(null); setVersionNumber(null); setNotice(""); }}
            onVersionChange={(number) => setVersionNumber(number)}
            onReview={reviewValue}
            onRetry={retryDocument}
            onVersionUpload={uploadVersion}
          />
        ) : selectedId && !detail ? (
          <div className="detail-loading"><LoaderCircle className="spin" size={22} /> Opening document record…</div>
        ) : (
          <section className="dashboard">
            <div className="page-heading">
              <div><div className="eyebrow"><span className="eyebrow-line"></span> DOCUMENT CONTROL <span className="eyebrow-count">{documents.length.toString().padStart(2, "0")} RECORDS</span></div><h1>Review desk<span className="period">.</span></h1><p>Every value has a source. Every change has a trail.</p></div>
              <button className="primary-button" onClick={() => { setUploadOpen(true); setNotice(""); }}><Plus size={17} /> Add document</button>
            </div>

            <div className="metric-grid">
              <div className="metric-card"><div className="metric-label">NEEDS YOUR EYE <span className="metric-icon warm"><CircleAlert size={15} /></span></div><div className="metric-value">{needsReview.toString().padStart(2, "0")}<span>fields</span></div><div className="metric-foot"><span className="tiny-bullet orange"></span> Pending human review</div></div>
              <div className="metric-card"><div className="metric-label">READY TO REVIEW <span className="metric-icon green"><FileCheck2 size={15} /></span></div><div className="metric-value">{readyCount.toString().padStart(2, "0")}<span>documents</span></div><div className="metric-foot"><span className="tiny-bullet green-dot"></span> Extraction complete</div></div>
              <div className="metric-card metric-card-dark"><div className="metric-label">IN THE QUEUE <span className="metric-icon dark"><LoaderCircle size={15} className={activeCount ? "spin" : ""} /></span></div><div className="metric-value">{activeCount.toString().padStart(2, "0")}<span>documents</span></div><div className="metric-foot"><span className="tiny-bullet pale"></span> Background processing</div><div className="metric-glow"></div></div>
            </div>

            <div className="table-section">
              <div className="section-heading"><div><span className="section-overline">YOUR LIBRARY</span><h2>Documents <span>{documents.length}</span></h2></div><div className="table-tools"><label className="search-box"><Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Find a document" /><kbd>⌘ K</kbd></label><button className="filter-button" onClick={() => setSearch("")}><Filter size={15} /> All files</button><button className="more-button" aria-label="More filters"><MoreHorizontal size={18} /></button></div></div>
              <div className="document-table">
                <div className="table-head"><span>DOCUMENT</span><span>STATUS</span><span>REVIEW PROGRESS</span><span>UPDATED</span><span></span></div>
                {loading ? <div className="empty-state"><LoaderCircle size={20} className="spin" /> Loading document library…</div> : filteredDocuments.length === 0 ? <div className="empty-state"><FolderOpen size={22} /><span>{documents.length ? "No documents match that search." : "Your document library is ready."}</span>{!documents.length && <button onClick={() => setUploadOpen(true)}>Upload your first PDF <ArrowUpRight size={14} /></button>}</div> : filteredDocuments.map((document) => (
                  <button className="document-row" key={document.id} onClick={() => openDocument(document)}>
                    <div className="document-identity"><div className={"file-icon file-icon-" + document.type}><FileText size={18} /></div><div className="document-copy"><b>{document.title}</b><span>{typeName(document.type)} <i>·</i> v{document.version_number || 1}</span></div></div>
                    <div className="document-status"><StatusPill status={document.status} /></div>
                    <div className="document-progress"><div className="progress-label"><span>{document.approved + document.corrected} of {document.total || "—"} reviewed</span><b>{document.total ? Math.round(((document.approved + document.corrected) / document.total) * 100) : 0}%</b></div><div className="progress-track"><span style={{ width: (document.total ? ((document.approved + document.corrected) / document.total) * 100 : 0) + "%" }} /></div></div>
                    <div className="document-date">{relativeDate(String(document.created_at || new Date().toISOString()))}</div><div className="row-arrow"><ArrowUpRight size={16} /></div>
                  </button>
                ))}
                <div className="table-foot"><span>Showing <b>{filteredDocuments.length}</b> of <b>{documents.length}</b> documents</span><span><span className="table-live-dot"></span> Synced moments ago</span></div>
              </div>
            </div>
            <div className="dashboard-note"><div className="note-mark"><ShieldCheck size={17} /></div><div><b>Evidence before approval</b><span>Each extracted value stays linked to the exact passage it came from.</span></div><ArrowUpRight size={15} /></div>
          </section>
        )}
      </main>

      {uploadOpen && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setUploadOpen(false); }}><form className="upload-modal" onSubmit={submitUpload}><div className="modal-topline"><div className="eyebrow"><span className="eyebrow-line"></span> NEW RECORD</div><button type="button" className="icon-button" onClick={() => setUploadOpen(false)} aria-label="Close"><X size={17} /></button></div><h2>Bring a document in<span className="period">.</span></h2><p>We’ll extract the fields and give each one a source trail.</p><label className="form-label">DOCUMENT TYPE<select value={upload.type} onChange={(event) => setUpload({ ...upload, type: event.target.value })}><option value="invoice">Invoice</option><option value="lease">Lease</option><option value="market_report">Market report</option></select></label><label className="form-label">TITLE<input value={upload.title} onChange={(event) => setUpload({ ...upload, title: event.target.value })} placeholder="e.g. Meridian invoice, October" /></label><label className="file-drop"><CloudUpload size={24} /><b>{upload.file ? upload.file.name : "Choose a PDF to upload"}</b><span>{upload.file ? "Ready to upload" : "PDF, up to 15 MB"}</span><input type="file" accept="application/pdf,.pdf" onChange={(event) => setUpload({ ...upload, file: event.target.files?.[0] || null })} /></label><div className="modal-actions"><button type="button" className="secondary-button" onClick={() => setUploadOpen(false)}>Cancel</button><button className="primary-button" disabled={working || !upload.file}>{working ? <LoaderCircle size={16} className="spin" /> : <FilePlus2 size={16} />} Upload & extract</button></div></form></div>}
    </div>
  );
}

function DocumentReview({
  detail, versionNumber, working, onBack, onVersionChange, onReview, onRetry, onVersionUpload
}: {
  detail: Detail;
  versionNumber: number;
  working: boolean;
  onBack: () => void;
  onVersionChange: (version: number) => void;
  onReview: (value: ValueItem, action: "approve" | "correct", corrected?: string, note?: string) => void;
  onRetry: (version?: number) => void;
  onVersionUpload: (event: ChangeEvent<HTMLInputElement>) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [corrections, setCorrections] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const selectedVersion = detail.version.version_number;
  const reviewed = detail.progress.approved + detail.progress.corrected;
  const progress = detail.progress.total ? Math.round((reviewed / detail.progress.total) * 100) : 0;

  function saveCorrection(value: ValueItem) {
    onReview(value, "correct", corrections[value.id], notes[value.id]);
    setEditing(null);
  }

  return (
    <section className="review-page">
      <div className="review-toolbar"><button className="back-link" onClick={onBack}><ArrowLeft size={15} /> All documents</button><div className="review-toolbar-right"><span className="secure-label"><ShieldCheck size={14} /> Review record</span><button className="icon-button" aria-label="More options"><MoreHorizontal size={18} /></button></div></div>
      <div className="review-heading"><div><div className="eyebrow"><span className="eyebrow-line"></span> {typeName(detail.document.type).toUpperCase()} <span className="eyebrow-count">RECORD {detail.document.id.slice(0, 8).toUpperCase()}</span></div><h1>{detail.document.title}<span className="period">.</span></h1><div className="review-subtitle"><StatusPill status={detail.version.status} /><span className="subtitle-divider"></span><span>Version {selectedVersion} of {detail.currentVersion}</span><span className="subtitle-divider"></span><span>{detail.values.length} expected fields</span></div></div><div className="review-actions"><label className={"secondary-button upload-version-button " + (working ? "disabled" : "")}><Plus size={15} /> New version<input type="file" accept="application/pdf,.pdf" disabled={working || detail.version.status === "queued" || detail.version.status === "extracting"} onChange={onVersionUpload} /></label><button className="icon-button" aria-label="More"><MoreHorizontal size={18} /></button></div></div>

      <div className="review-summary"><div className="review-summary-main"><div className="summary-progress-ring"><span>{progress}<small>%</small></span><svg viewBox="0 0 44 44"><circle cx="22" cy="22" r="18" /><circle className="ring-value" cx="22" cy="22" r="18" style={{ strokeDasharray: 113, strokeDashoffset: 113 - (113 * progress) / 100 }} /></svg></div><div className="summary-copy"><b>{detail.progress.pending ? detail.progress.pending + " fields need your review" : "Review complete"}</b><span>{detail.progress.approved} approved <i>·</i> {detail.progress.corrected} corrected <i>·</i> {detail.progress.carried_over} carried over</span></div></div><div className="summary-right"><label className="version-select-label">VERSION<select value={versionNumber} onChange={(event) => onVersionChange(Number(event.target.value))}>{detail.versions.map((version) => <option value={version.version_number} key={version.id}>Version {version.version_number}</option>)}</select><ChevronDown size={14} /></label><span className="filename-label"><FileText size={13} /> {detail.version.original_filename}</span></div></div>

      {detail.version.status === "failed" && <div className="failure-banner"><CircleAlert size={18} /><div><b>Extraction needs attention</b><span>{detail.version.last_error || "The extraction worker could not finish this version."}</span></div><button className="secondary-button" disabled={working} onClick={() => onRetry(selectedVersion)}><RefreshCw size={14} /> Retry</button></div>}
      {(detail.version.status === "queued" || detail.version.status === "extracting") && <div className="processing-banner"><Sparkles size={17} /><div><b>{detail.version.status === "queued" ? "Waiting for an extraction worker" : "Reading and extracting this document"}</b><span>This page refreshes automatically as the background job progresses.</span></div><LoaderCircle className="spin" size={17} /></div>}

      {detail.version.status === "extracted" && detail.values.length > 0 ? <div className="review-layout"><div className="values-column"><div className="column-title"><div><span className="section-overline">FIELD-BY-FIELD REVIEW</span><h2>Extracted values <span className="value-count">{detail.values.length}</span></h2></div><span className="legend"><i></i> Evidence verified</span></div><div className="value-list">{detail.values.map((value, index) => <ValueCard key={value.id} value={value} index={index} working={working} editing={editing === value.id} correction={corrections[value.id] || ""} note={notes[value.id] || ""} onEdit={() => { setEditing(editing === value.id ? null : value.id); setCorrections({ ...corrections, [value.id]: valueText(value.current_value) === "Not found" ? "" : valueText(value.current_value) }); }} onCorrection={(next) => setCorrections({ ...corrections, [value.id]: next })} onNote={(next) => setNotes({ ...notes, [value.id]: next })} onApprove={() => onReview(value, "approve")} onSave={() => saveCorrection(value)} onCancel={() => setEditing(null)} />)}</div></div><aside className="source-column"><div className="source-sticky"><div className="source-heading"><div><span className="section-overline">SOURCE DOCUMENT</span><h3>Version {selectedVersion}</h3></div><span className="source-page">PDF <span>·</span> 01</span></div><div className="source-paper"><div className="paper-top"><span>DOCUMENT TEXT</span><span className="verified-badge"><Check size={11} /> VERIFIED</span></div><div className="paper-content">{detail.version.parsed_text ? <p>{detail.version.parsed_text}</p> : <p className="paper-placeholder">Source text is saved with this version after extraction completes.</p>}</div><div className="paper-bottom"><span><ShieldCheck size={13} /> Quotes matched to parsed text</span></div></div><div className="source-note"><div className="source-note-icon"><ArrowDownLeft size={16} /></div><p>Each quote is checked against this version’s parsed text before it can be saved as a value.</p></div></div></aside></div> : detail.version.status === "extracted" && <div className="gap-empty"><FileCheck2 size={22} /><b>Extraction finished, but no field records were returned.</b><span>Check the configured document type fields and retry this version.</span></div>}

      <div className="review-footer"><span><ShieldCheck size={14} /> Changes are saved to the version history.</span><span>Last refreshed automatically <span className="table-live-dot"></span></span></div>
    </section>
  );
}

function ValueCard({
  value, index, working, editing, correction, note, onEdit, onCorrection, onNote, onApprove, onSave, onCancel
}: {
  value: ValueItem;
  index: number;
  working: boolean;
  editing: boolean;
  correction: string;
  note: string;
  onEdit: () => void;
  onCorrection: (value: string) => void;
  onNote: (value: string) => void;
  onApprove: () => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const hasValue = value.current_value !== null && value.current_value !== undefined;
  const previous = value.previous_review_status === "corrected" ? value.previous_reviewed_value : value.previous_version_value;
  const hasPrevious = value.previous_review_status !== null || previous !== null && previous !== undefined;
  const statusLabel = value.carried_over ? "Carried over" : value.review_status === "approved" ? "Approved" : value.review_status === "corrected" ? "Corrected" : "Needs review";
  return (
    <article className={"value-card " + (value.review_status === "pending" ? "is-pending" : "is-reviewed")} style={{ animationDelay: (index * 55) + "ms" }}>
      <div className="value-card-top"><div className="field-meta"><span className="field-index">{String(index + 1).padStart(2, "0")}</span><span className="field-name">{fieldName(value.field_name)}</span><span className="field-type">{value.field_type}</span></div><div className="value-state"><span className={"review-state state-" + value.review_status}>{value.review_status === "approved" ? <BadgeCheck size={13} /> : value.review_status === "corrected" ? <CheckCheck size={13} /> : <Clock3 size={13} />}{statusLabel}</span></div></div>
      <div className="value-display"><span className="value-kicker">{value.review_status === "corrected" ? "REVIEWED VALUE" : "EXTRACTED VALUE"}</span><div className={hasValue ? "value-text" : "value-text gap-value"}>{hasValue ? valueText(value.current_value) : <><span>Gap</span><small>{value.gap_reason || "No supported value was found."}</small></>}</div></div>
      {value.carried_over && value.review_status !== "pending" && <div className="carry-note"><Check size={12} /> Review carried forward: its evidence is unchanged.</div>}
      {hasPrevious && <div className="previous-value"><span>PREVIOUS VERSION</span><b>{valueText(previous)}</b><small>{value.previous_review_status || "pending"}{value.previous_note ? " · " + value.previous_note : ""}</small></div>}
      {value.evidence ? <div className="evidence-box"><div className="evidence-label"><span><ShieldCheck size={13} /> SOURCE EVIDENCE</span><b>VERBATIM MATCH</b></div><blockquote>“{value.evidence}”</blockquote></div> : <div className="evidence-missing"><CircleAlert size={14} /><span>No verified quote is available. This gap cannot be approved as-is.</span></div>}
      {value.reviewer_note && value.review_status !== "pending" && <div className="saved-note"><span>REVIEW NOTE</span><p>{value.reviewer_note}</p></div>}
      {editing ? <div className="correction-editor"><label>Correct value<input autoFocus value={correction} onChange={(event) => onCorrection(event.target.value)} placeholder="Enter the value supported by the document" /></label><label>Note <span>OPTIONAL</span><input value={note} onChange={(event) => onNote(event.target.value)} placeholder="Add context for this correction" /></label><div className="editor-actions"><button className="text-button" onClick={onCancel} type="button">Cancel</button><button className="small-primary" onClick={onSave} disabled={working || !correction.trim()} type="button"><Check size={14} /> Save correction</button></div></div> : <div className="value-actions">{value.review_status === "pending" ? <><button className="approve-button" onClick={onApprove} disabled={working || !hasValue}><Check size={15} /> Approve</button><button className="correct-button" onClick={onEdit}><span className="edit-glyph">✎</span> Correct value</button></> : <button className="change-review-button" onClick={onEdit}>Change review <ArrowUpRight size={13} /></button>}</div>}
    </article>
  );
}

export default App;
