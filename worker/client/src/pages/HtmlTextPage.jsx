import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { sanitizeHtml } from '../../../src/sanitize/html.ts';
import { API, api } from '../api/client';
import { brokenFormulas as brokenTex } from '../lib/math';
import { useSession } from '../api/session.jsx';
import CommentsPanel, { CommentsJumpLink } from '../components/CommentsPanel';
import MetadataPanel from '../components/MetadataPanel';
import TextSettingsPanel, { savedRunNote, useSavedModel, useTextSettings } from '../components/TextSettingsPanel';
import FigurePanel from '../components/FigurePanel';
import RichEditor from '../components/RichEditor';
import { browserStorage } from '../lib/storage';

const VIEW_PREF = 'manifold-companion:prefs:html-view';
const readView = () => { try { return browserStorage().getItem(VIEW_PREF) === 'source' ? 'source' : 'rich'; } catch { return 'rich'; } };
const SIDE_PREF = 'manifold-companion:prefs:html-side';
const readSide = () => { try { return browserStorage().getItem(SIDE_PREF) === 'export' ? 'export' : 'pdf'; } catch { return 'pdf'; } };
import SandboxedPreview from '../components/SandboxedPreview';
import { useTextUndo } from '../hooks/useTextUndo';
import SourcePdfPane, { pageAtOffset } from '../components/SourcePdfPane';
import VersionHistory from '../components/VersionHistory';
import { ErrorNote, ModelPicker, QuotaLine } from '../components/ui';
import { blobToDataUri, prepareImage } from '../lib/image';
import { checkList, convertPdf, keptPages, pdfFingerprint } from '../lib/tasks';
import { pdfFileProblem } from '../lib/limits';
import { relativeTime } from '../components/CommentsPanel';
import { replaceWarning } from '../lib/versions';
import { useConfirm } from '../components/ConfirmDialog';
import useFileDrop, { DropOverlay } from '../hooks/useFileDrop';
import { DraftBanner, useDraftKeeper, useLeaveGuard, useStoredDraft } from '../hooks/useUnsaved';
import { useShortcut } from '../hooks/useShortcuts';
import { draftDiffers, savedChangedSince } from '../lib/drafts';
import { saveFromBase } from '../lib/stale-save';

/** "1, 3-5" -> Set {1,3,4,5} */
export function parsePages(spec) {
  const out = new Set();
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(part);
    if (!m) continue;
    const a = Number(m[1]);
    const b = Number(m[2] ?? m[1]);
    for (let n = Math.min(a, b); n <= Math.max(a, b) && n - a < 2000; n += 1) out.add(n);
  }
  return out;
}

/** TeX fragments KaTeX (the on-screen renderer) cannot parse, found as legacy auto-render finds them. */
const brokenFormulas = (html) => brokenTex(sanitizeHtml(html));

export default function HtmlTextPage({ data, reload }) {
  const { refresh, session } = useSession();
  const confirm = useConfirm();
  const { text, role } = data;
  const canEdit = role !== 'viewer';
  const [html, setHtml] = useState(null);
  const [saved, setSaved] = useState('');
  const [figures, setFigures] = useState([]);
  const [images, setImages] = useState({});
  const [file, setFile] = useState(null);
  const [mathSpec, setMathSpec] = useState('');
  const [allMath, setAllMath] = useState(false);
  const [settings, setSettings] = useTextSettings(text.id);
  // The models are the text's saved settings: choosing one here saves it (and the settings panel shows it).
  const [model, setModel] = useSavedModel(text.id, settings, setSettings, 'model', (e) => setError(e));
  const [mathModel, setMathModel] = useSavedModel(text.id, settings, setSettings, 'math_model', (e) => setError(e));
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState(null);
  const controller = useRef(null);
  const done = useRef(new Map());
  const pageWarnings = useRef(new Map());
  const [checks, setChecks] = useState([]);
  const [figureNote, setFigureNote] = useState('');
  // The visual editor is the default view; the HTML source is the other. A document the editor cannot hold opens as source.
  const [view, setViewState] = useState(readView);
  const [fallback, setFallback] = useState(null);
  const [figuresLoaded, setFiguresLoaded] = useState(false);
  const setView = (v) => { setViewState(v); setFallback(null); try { browserStorage().setItem(VIEW_PREF, v); } catch { /* unavailable */ } };
  const richShown = view === 'rich' && !fallback;
  // New saved content (loaded, converted, restored, saved): the visual editor tries it again.
  useEffect(() => { setFallback(null); }, [saved]);
  const [versionKey, setVersionKey] = useState(0);
  const figureInput = useRef(null);
  const source = useRef(null);
  // The source view keeps its own undo: Safari loses the browser's with every preview reload (lib/text-undo.js).
  const sourceUndo = useTextUndo(html, setHtml, source, text.id);
  // Beside the text: the source PDF (to proofread against) or the page as exported.
  const [side, setSideState] = useState(readSide);
  const setSide = (v) => { setSideState(v); try { browserStorage().setItem(SIDE_PREF, v); } catch { /* unavailable */ } };
  const showPdf = data.text.has_source_pdf && side === 'pdf';
  const editorBox = useRef(null);
  const [cursorPage, setCursorPage] = useState(null);
  // The page the cursor is on in the visual editor: its nearest <section data-page>.
  useEffect(() => {
    const onSel = () => {
      const node = document.getSelection()?.anchorNode;
      const el = node && (node.nodeType === 1 ? node : node.parentElement);
      if (!el || !editorBox.current?.contains(el)) return;
      const n = Number(el.closest('[data-page]')?.getAttribute('data-page'));
      if (n) setCursorPage(n);
    };
    document.addEventListener('selectionchange', onSel);
    return () => document.removeEventListener('selectionchange', onSel);
  }, []);
  const sourceCursor = (e) => { const n = pageAtOffset(e.target.value, e.target.selectionStart); if (n) setCursorPage(n); };

  const dirty = html !== null && html !== saved;
  useLeaveGuard(dirty);
  useDraftKeeper({ textId: text.id, target: { kind: 'html' }, content: html ?? '', saved, dirty });
  const { draft: stored, discard } = useStoredDraft(text.id);
  const [offer, setOffer] = useState(true);
  useEffect(() => { if (dirty) setOffer(false); }, [dirty]);
  const showDraft = offer && html !== null && stored?.target.kind === 'html' && draftDiffers(stored, saved);

  const htmlRev = useRef(undefined); // the rev of the HTML as loaded, converted or saved here (stale-save check)
  const loadHtml = () => api.get(`/api/texts/${text.id}/html`).then((r) => { htmlRev.current = r.rev; setHtml(r.html_content); setSaved(r.html_content); }, setError);
  const loadFigures = async () => {
    const { figures: list } = await api.get(`/api/texts/${text.id}/figures`);
    setFigures(list);
    // Previews run in an opaque-origin sandbox that cannot fetch app URLs, so figures are inlined as data: URIs.
    const entries = await Promise.all(list.map(async (f) => [f.filename, await blobToDataUri(await (await api.raw(`/api/texts/${text.id}/figures/${f.id}`)).blob())]));
    setImages(Object.fromEntries(entries));
    setFiguresLoaded(true);
  };
  useEffect(() => { loadHtml(); loadFigures().catch((e) => { setFiguresLoaded(true); setError(e); }); }, [text.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const addFigure = async (f) => {
    const { blob, width, height } = await prepareImage(f);
    await api.upload(`/api/texts/${text.id}/figures`, blob, { filename: f.name.replace(/\.[^.]+$/, '') + '.jpg', query: { width: String(width), height: String(height) } });
  };
  // Which PDF the pages converted so far came from: a chosen file, or the stored source PDF.
  const [runFrom, setRunFrom] = useState(null);
  // A stopped conversion kept on the server (pages already paid for), and the fingerprint of the chosen file.
  const [keptRun, setKeptRun] = useState(null);
  const [fileSource, setFileSource] = useState(null);
  const loadKeptRun = () => (canEdit ? api.get(`/api/texts/${text.id}/conversion`).then((r) => setKeptRun(r.run ?? null), () => setKeptRun(null)) : Promise.resolve());
  useEffect(() => { loadKeptRun(); }, [text.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const chooseFile = (f) => {
    setFile(f); setRunFrom(null); setFileSource(null); done.current = new Map(); pageWarnings.current = new Map();
    if (f) pdfFingerprint(f).then((fp) => setFileSource({ file: f, fp }), () => {});
  };
  const fileResumes = keptRun && fileSource?.file === file && fileSource.fp === keptRun.source;
  const discardKept = async () => {
    if (!(await confirm({ title: 'Discard the kept pages?', message: `Discard the ${keptRun.kept} converted page${keptRun.kept === 1 ? '' : 's'} of the stopped conversion? Converting this PDF again will pay for them again.`, confirmLabel: 'Discard', danger: true }))) return;
    try { await api.del(`/api/texts/${text.id}/conversion`); setKeptRun(null); } catch (e) { setError(e); }
  };
  // A dropped PDF becomes the file to convert (nothing is sent until "Convert PDF"); dropped images become figures.
  const dragging = useFileDrop({
    enabled: canEdit && !progress,
    onDrop: async (files) => {
      setError(null);
      const pdfs = files.filter((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
      const imgs = files.filter((f) => !pdfs.includes(f) && (/^image\//i.test(f.type) || /\.(jpe?g|png|webp|gif|bmp|tiff?|hei[cf]|avif)$/i.test(f.name)));
      const refused = files.filter((f) => !pdfs.includes(f) && !imgs.includes(f)).map((f) => f.name);
      if (pdfs.length) chooseFile(pdfs[0]);
      try {
        for (const f of imgs) await addFigure(f);
        if (imgs.length) { await loadFigures(); refresh(); }
      } catch (err) { setError(err); return; }
      const notes = [pdfs.length > 1 ? `Only one PDF is converted at a time; chose ${pdfs[0].name}.` : '', refused.length ? `Not used, not a PDF or an image: ${refused.join(', ')}.` : ''].filter(Boolean);
      if (notes.length) setError({ message: notes.join(' ') });
    },
  });

  // `resume`: the person chose to continue the stopped conversion; it must not quietly become a full one.
  const convert = async (stored = false, resume = false) => {
    if (!stored && !file) return;
    if (runFrom && runFrom !== (stored ? 'stored' : 'file')) { done.current = new Map(); pageWarnings.current = new Map(); }
    if (saved && done.current.size === 0 && !(await confirm({ title: 'Replace the current HTML?', message: replaceWarning('Convert this PDF and replace the current HTML?'), confirmLabel: 'Convert and replace' }))) return;
    controller.current = new AbortController();
    setError(null);
    try {
      let pdfFile = file;
      if (stored) {
        // The stored source, read back from this app: nothing to choose or upload again.
        const blob = await (await api.raw(`/api/texts/${text.id}/source-pdf`, { signal: controller.current.signal })).blob();
        pdfFile = new File([blob], data.text.source_pdf_name || 'source.pdf', { type: 'application/pdf' });
      }
      const fp = await pdfFingerprint(pdfFile);
      let tooBig = null;
      const resuming = done.current.size === 0 && keptRun?.source === fp;
      if (resume && !resuming && done.current.size === 0) {
        setError({ message: 'The stored PDF is not the one the stopped conversion used, so nothing was converted. Choose that PDF to continue, or convert the stored PDF from the start.' });
        return;
      }
      if (resuming) {
        const kept = await keptPages(text.id, fp);
        done.current = kept.done;
        pageWarnings.current = kept.warnings;
      } else if (stored || done.current.size) {
        // the stored PDF, or a run already under way from this file: nothing to upload
      } else if ((tooBig = session?.limits ? pdfFileProblem({ name: file.name, bytes: file.size, maxPdfBytes: session.limits.max_pdf_bytes, usedBytes: data.text.has_source_pdf ? 0 : session.storage.used_bytes, quotaBytes: data.text.has_source_pdf ? Infinity : session.storage.quota_bytes }) : null)) {
        setError({ message: tooBig });
        return;
      } else if (!data.text.has_source_pdf || (await confirm({ title: 'Replace the stored PDF?', message: 'Replace the stored source PDF with this file? The old PDF is deleted.', confirmLabel: 'Replace the PDF' }))) {
        await api.upload(`/api/texts/${text.id}/source-pdf`, file, { method: 'PUT', filename: file.name, query: { replace: '1' } });
      }
      setRunFrom(stored ? 'stored' : 'file');
      const r = await convertPdf({ textId: text.id, file: pdfFile, mathPages: parsePages(mathSpec), allMath, model, mathModel, signal: controller.current.signal, done: done.current, warnings: pageWarnings.current, onProgress: setProgress, resumeSource: fp });
      setChecks(checkList(r.warnings));
      setVersionKey((k) => k + 1);
      done.current = new Map();
      pageWarnings.current = new Map();
      htmlRev.current = r.rev;
      setRunFrom(null);
      setKeptRun(null); // saved as a conversion: the server cleared the kept pages
      setHtml(r.html);
      setSaved(r.html);
      reload();
      refresh();
    } catch (e) {
      if (e.name !== 'AbortError') setError({ ...e, message: `${e.message} Pages converted so far are kept, also if this page is reloaded; start again to continue from page ${done.current.size + 1}.` });
      loadKeptRun();
    } finally { setProgress(null); }
  };

  const save = async () => {
    setFigureNote('');
    try {
      const r = await saveFromBase({ send: (base_rev) => api.put(`/api/texts/${text.id}/html`, { html_content: html, base_rev }), base: htmlRev.current, confirm, what: 'the HTML' });
      htmlRev.current = r.rev;
      if (r.sanitized) await loadHtml();
      else setSaved(html);
      setVersionKey((k) => k + 1);
    } catch (e) { setError(e); }
  };

  useShortcut('save', () => { if (dirty) save(); }, canEdit);

  const repair = async () => {
    const broken = brokenFormulas(html ?? '');
    if (broken.length === 0) { setError({ message: 'Every formula renders; nothing to repair.' }); return; }
    try {
      const { formulas } = await api.post(`/api/texts/${text.id}/formula-repair`, { formulas: broken });
      let next = html;
      for (const f of formulas) next = next.split(f.original).join(f.repaired);
      setHtml(next);
    } catch (e) { setError(e); }
  };

  return (
    <div>
      <DropOverlay show={dragging} label="Drop a PDF to convert, or images to add as figures" />
      <p className="text-sm"><Link to={`/projects/${text.project_id}`}>Back to project</Link></p>
      <h1 className="doc-title mt-1 text-3xl">{text.name}</h1>
      {showDraft ? <DraftBanner what="the HTML" at={stored.at} savedChanged={savedChangedSince(stored, saved)} onRestore={() => { setOffer(false); setHtml(stored.content); }} onDiscard={() => { discard(); setOffer(false); }} /> : null}
      <ErrorNote error={error} onDismiss={() => setError(null)} />
      {checks.length ? (
        <section aria-labelledby="checks-title" className="my-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
          <h2 id="checks-title" className="text-sm font-semibold">Check these by eye</h2>
          <ul className="mt-1 list-disc pl-5">{checks.map((c) => <li key={c}>{c}</li>)}</ul>
          <button type="button" className="mt-1 underline" onClick={() => setChecks([])}>Dismiss</button>
        </section>
      ) : null}
      {canEdit ? (
        <section className="mt-4 space-y-3 rounded-md border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-800">
          <h2 className="text-base">Convert a PDF</h2>
          <p className="text-sm text-slate-600 dark:text-slate-300">Each page is drawn as an image in your browser and converted one page at a time. Mark pages with mathematics or complex tables to send them to the stronger math model.</p>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <input type="file" accept="application/pdf" aria-label="PDF file" onChange={(e) => chooseFile(e.target.files[0] ?? null)} />
            <span role="status" className="text-slate-700 dark:text-slate-200">{file ? `Chosen: ${file.name}${fileResumes ? `. This is the PDF of the stopped conversion: its ${keptRun.kept} kept pages are not converted again.` : ''}` : 'Or drop a PDF anywhere on this page (images dropped become figures).'}</span>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-sm">
            <label><input type="checkbox" checked={allMath} onChange={(e) => setAllMath(e.target.checked)} /> Every page has math or tables</label>
            {!allMath ? <label>Math or table pages <input className="field inline-block w-40" placeholder="e.g. 2, 5-9" value={mathSpec} onChange={(e) => setMathSpec(e.target.value)} /></label> : null}
          </div>
          <div className="flex flex-wrap gap-4">
            <ModelPicker task="html_page" value={model} onChange={setModel} label="Page model" />
            <ModelPicker task="html_math" value={mathModel} onChange={setMathModel} label="Math and tables model" />
          </div>
          {savedRunNote(settings, 'pdf') ? <p className="text-xs text-slate-700 dark:text-slate-200">{savedRunNote(settings, 'pdf')}</p> : null}
          {keptRun && !progress ? (
            <div role="status" className="rounded-md border border-sky-300 bg-sky-50 px-3 py-2 text-sm text-sky-950 dark:border-sky-700 dark:bg-sky-950 dark:text-sky-100">
              A conversion stopped after {keptRun.kept} of {keptRun.total_pages} pages ({relativeTime(keptRun.updated_at)}). Those pages are kept for a week: continue with the same PDF and only the rest is converted.
              {' '}<button type="button" className="underline" onClick={discardKept}>Discard the kept pages</button>
            </div>
          ) : null}
          {progress ? (
            <p className="flex items-center gap-3 text-sm" role="status">{progress.stage === 'assemble' ? 'Assembling the document' : `${progress.stage === 'render' ? 'Drawing' : 'Converting'} page ${progress.page} of ${progress.total}${progress.math ? ' with the math model' : ''}`}<button className="btn-danger" type="button" onClick={() => controller.current?.abort()}>Cancel</button></p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {/* Not before the current HTML has loaded: until then `saved` is empty and a conversion would replace the HTML without the warning. */}
              <button className="btn-primary" type="button" disabled={!file || html === null} onClick={() => convert(false)}>{(done.current.size && runFrom === 'file') || fileResumes ? 'Continue converting' : 'Convert PDF'}</button>
              {data.text.has_source_pdf ? (
                <button className="btn-quiet" type="button" aria-describedby={`stored-hint-${text.id}`} disabled={html === null} onClick={() => convert(true, !!keptRun && !(done.current.size && runFrom === 'stored'))}>{(done.current.size && runFrom === 'stored') || keptRun ? 'Continue converting the stored PDF' : data.text.has_html ? 'Convert the stored PDF again' : 'Convert the stored PDF'}</button>
              ) : null}
              {data.text.has_source_pdf ? <span id={`stored-hint-${text.id}`} className="text-xs text-slate-600 dark:text-slate-300">Uses {data.text.source_pdf_name || 'the stored source PDF'}, already saved with this text; nothing is uploaded again. Each page is a model call on your allowance.</span> : null}
            </div>
          )}
          <QuotaLine />
        </section>
      ) : null}

      {canEdit && html !== null ? <FigurePanel textId={text.id} html={html} setHtml={setHtml} figures={figures} onUploaded={async () => { await loadFigures(); refresh(); }} hasSourcePdf={data.text.has_source_pdf} file={file} announce={setFigureNote} /> : null}
      {figureNote ? <p role="status" className="mt-2 text-sm text-slate-700 dark:text-slate-200">{figureNote}</p> : null}
      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-baseline gap-3"><h2 id="editor-title" className="text-base">The text</h2><CommentsJumpLink textId={text.id} /></span>
            <div role="group" aria-label="Editor view" className="inline-flex rounded-md border border-slate-300 dark:border-slate-600">
              <button type="button" className={`px-3 py-1 text-sm ${richShown ? 'bg-cail-navy text-white dark:bg-slate-200 dark:text-slate-900' : ''}`} aria-pressed={richShown} onClick={() => setView('rich')}>Visual editor</button>
              <button type="button" className={`px-3 py-1 text-sm ${!richShown ? 'bg-cail-navy text-white dark:bg-slate-200 dark:text-slate-900' : ''}`} aria-pressed={!richShown} onClick={() => setView('source')}>HTML source</button>
            </div>
          </div>
          {fallback ? (
            <div role="status" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
              This HTML has {fallback.length ? fallback.join(', ') : 'markup'} that the visual editor cannot show, so it is open as HTML source; nothing is changed or lost. Edit it here, or remove those parts to use the visual editor.
            </div>
          ) : null}
          {richShown ? (
            html !== null && figuresLoaded ? (
              <>
                <p id="rich-label" className="sr-only">Text of {text.name}, visual editor. Formulas are shown with KaTeX; select one and press Enter, or click it, to edit its TeX.</p>
                <div ref={editorBox}><RichEditor value={html} onChange={setHtml} onFallback={(reasons) => setFallback(reasons)} figures={figures} textId={text.id} readOnly={!canEdit} labelledBy="rich-label" /></div>
                <p className="text-xs text-slate-600 dark:text-slate-300">Formulas are TeX: click one (or select it and press Enter) to edit it. Table rows and columns, and anything the toolbar does not offer, are edited in the HTML source.</p>
              </>
            ) : <p role="status" className="text-sm">Opening the text</p>
          ) : (
            <>
              <label className="label" htmlFor="html-source">HTML (sanitized when saved). Write formulas as TeX in \( \) or \[ \]: the preview renders them with KaTeX, and the export converts them to MathML.</label>
              <textarea ref={source} id="html-source" className="field min-h-[28rem] font-mono text-xs" value={html ?? ''} readOnly={!canEdit} onKeyDown={canEdit ? sourceUndo.onKeyDown : undefined} onChange={(e) => { sourceUndo.typed(); setHtml(e.target.value); }} onSelect={sourceCursor} onClick={sourceCursor} onKeyUp={sourceCursor} />
            </>
          )}
          {canEdit ? (
            <div className="flex flex-wrap gap-2">
              <button className="btn-primary" type="button" onClick={save} disabled={html === saved}>Save HTML</button>
              <button className="btn-quiet" type="button" onClick={repair} disabled={!html}>Repair broken formulas</button>
              <input ref={figureInput} type="file" accept="image/*" className="hidden" onChange={async (e) => {
                const f = e.target.files[0]; e.target.value = '';
                if (!f) return;
                try { await addFigure(f); await loadFigures(); refresh(); } catch (err) { setError(err); }
              }} />
              <button className="btn-quiet" type="button" onClick={() => figureInput.current?.click()}>Add a figure image</button>
            </div>
          ) : null}
          {figures.length ? <p className="text-xs text-slate-500 dark:text-slate-400">Figures (reference with &lt;img src="name"&gt;): {figures.map((f) => f.filename).join(', ')}</p> : null}
          {data.text.has_source_pdf ? <a className="text-sm" href={`${API}/texts/${text.id}/source-pdf`}>Download the source PDF</a> : null}
        </div>
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base">{showPdf ? 'Source PDF' : 'As exported'}</h2>
            {data.text.has_source_pdf ? (
              <div role="group" aria-label="Beside the text" className="inline-flex rounded-md border border-slate-300 dark:border-slate-600">
                <button type="button" className={`px-3 py-1 text-sm ${showPdf ? 'bg-cail-navy text-white dark:bg-slate-200 dark:text-slate-900' : ''}`} aria-pressed={showPdf} onClick={() => setSide('pdf')}>Source PDF</button>
                <button type="button" className={`px-3 py-1 text-sm ${!showPdf ? 'bg-cail-navy text-white dark:bg-slate-200 dark:text-slate-900' : ''}`} aria-pressed={!showPdf} onClick={() => setSide('export')}>As exported</button>
              </div>
            ) : null}
          </div>
          {showPdf ? <SourcePdfPane textId={text.id} fileName={data.text.source_pdf_name} page={cursorPage} /> : <SandboxedPreview html={html ?? ''} images={images} title="Preview of the HTML" className="min-h-[28rem]" />}
        </div>
      </div>
      <VersionHistory textId={text.id} type="html" canRestore={canEdit} refreshKey={versionKey} images={images} dirty={dirty} onRestored={() => { loadHtml(); refresh(); }} />
      <TextSettingsPanel textId={text.id} kind="pdf" canEdit={canEdit} settings={settings} onSaved={setSettings} />
      <MetadataPanel textId={text.id} canEdit={canEdit} />
      <CommentsPanel textId={text.id} canWrite={canEdit} source={html === null ? null : { text: html, pageId: null, textareaRef: source, selectable: !richShown }} onNeedSource={() => setView('source')} />
    </div>
  );
}
