import { viewMarkdownPlugin } from "../../views/view-markdown-plugin";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject, type ReactElement, type ReactNode } from "react";
import { getResolvedThemeMode, subscribeToTheme } from "@/app/theme";
import { createPortal } from "react-dom";
import {
  MDXEditor, type MDXEditorMethods,
  headingsPlugin, listsPlugin, quotePlugin, linkPlugin, linkDialogPlugin,
  imagePlugin, tablePlugin, thematicBreakPlugin, frontmatterPlugin,
  codeBlockPlugin, codeMirrorPlugin, diffSourcePlugin, toolbarPlugin, markdownShortcutPlugin,
  realmPlugin, addSyntaxExtension$, viewMode$, readOnly$, activeEditor$, openLinkEditDialog$, markdownProcessingError$, markdown$, muteChange$, createRootEditorSubscription$, useCellValue, usePublisher, type RealmPlugin, type ViewMode,
} from "@mdxeditor/editor";
import { EditorView } from "@codemirror/view";
import { Transaction } from "@codemirror/state";
import { Code, FileText, GitCompareArrows, Ellipsis, Link } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { MarkdownImageDialog } from "./markdown-image-dialog";
import "./markdown-editor-vendor.css";
import "./markdown-editor.css";
import { markdownCodeTheme } from "./markdown-code-theme";
import { t } from "@/i18n";
import { markdownBlocksPlugin } from "./markdown-block-controls";
import { preservedFrontmatterPlugin } from "./markdown-frontmatter-plugin";
import { documentFingerprint, literalHtmlSyntax, requiresMarkdownSource } from "./markdown-document-sync";
import { preserveMarkdownFrontmatter } from "./markdown-block-model";
import { createTypingReporter } from "./markdown-typing-reporter";
import { $getNearestNodeFromDOMNode, getNearestEditorFromDOMNode, type EditorState } from "lexical";

// Lexical renders app-specific schemes as about:blank. Read the original link
// from its document state and route clicks through the host, without weakening
// the editor's URL sanitizer or rewriting the saved Markdown.
const appLinkNavigationPlugin = realmPlugin<{ getOpen: () => ((href: string) => void) | undefined; openOnClick?: (href: string) => boolean }>({
  init(realm, params) {
    realm.pub(createRootEditorSubscription$, editor => {
      const click = (event: MouseEvent) => {
        const open = params?.getOpen();
        if (!open || !(event.target instanceof Node)) return;
        const target = event.target;
        // Table cells have their own Lexical editor and link nodes.
        const linkEditor = getNearestEditorFromDOMNode(target) ?? editor;
        const href = linkEditor.getEditorState().read(() => {
          let node = $getNearestNodeFromDOMNode(target);
          while (node && node.getType() !== "link" && node.getType() !== "autolink") node = node.getParent();
          const data = node?.exportJSON();
          return data && "url" in data && typeof data.url === "string" ? data.url : null;
        }, { editor: linkEditor });
        if (!href || href.startsWith("#") || (linkEditor.isEditable() && !event.metaKey && !event.ctrlKey
          && !/^legalwork(?:task|-view|-wiki):/i.test(href) && !params?.openOnClick?.(href))) return;
        event.preventDefault();
        event.stopPropagation();
        open(href);
      };
      return editor.registerRootListener((root, previous) => {
        previous?.removeEventListener("click", click, true);
        root?.addEventListener("click", click, true);
      });
    });
  },
});

type Props = {
  value: string;
  baseline: string;
  readOnly?: boolean;
  onChange: (value: string) => void;
  imageUpload: (file: File) => Promise<string>;
  imagePreview: (source: string) => Promise<string>;
  extensions?: RealmPlugin[];
  viewModeRequest?: { mode: ViewMode };
  linkSuggestions?: string[];
  LinkDialog?: () => ReactElement;
  /** Place page options beside an external title instead of above the editor body. */
  toolbarTarget?: HTMLElement | null;
  toolbarMenuItems?: ReactNode;
  onOpenLink?: (url: string) => void;
  openLinkOnClick?: (href: string) => boolean;
  suppressHtmlProcessing?: boolean;
  allowDiff?: boolean;
  /** Render typed properties outside the editor while keeping full-file Source editing. */
  externalFrontmatter?: boolean;
  /** Reattach page content managed outside the rich-text body. Source stays complete. */
  serializeRichText?: (previous: string, body: string) => string;
  /** With a flush handle the document is exported once per typing pause instead of on every key; the owner calls
   * `flushRef.current()` before it reads what was typed (save, close, dirty checks). Without one every edit is reported at once. */
  flushRef?: MutableRefObject<(() => void) | null>;
};

/** A pause in typing: the document is exported (and checked for source-only syntax) after this long without an edit. */
export const MARKDOWN_TYPING_PAUSE_MS = 300;

function MarkdownToolbar({ rawMarkdown, showLink = true, allowDiff, literalHtml, menuItems }: { rawMarkdown: () => string; showLink?: boolean; allowDiff: boolean; literalHtml: boolean; menuItems?: ReactNode }) {
  const mode = useCellValue(viewMode$);
  const readOnly = useCellValue(readOnly$);
  const editLink = usePublisher(openLinkEditDialog$);
  const activeEditor = useCellValue(activeEditor$);
  const changeMode = usePublisher(viewMode$);
  const changeSource = usePublisher(markdown$);
  // Lexing the whole document: when the options menu opens, and in Source view once per typing pause (for the
  // note) — never while typing in rich text, where neither is shown.
  const [sourceRequired, setSourceRequired] = useState(false);
  useEffect(() => {
    if (mode === "rich-text") return;
    const timer = setTimeout(() => setSourceRequired(requiresMarkdownSource(rawMarkdown(), literalHtml)), MARKDOWN_TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  });
  const selectMode = (next: ViewMode) => {
    const raw = rawMarkdown();
    changeMode(next);
    if (next !== "rich-text") changeSource(raw);
  };
  return <div className="lw-markdown-tools">
    {showLink && mode === "rich-text" && !readOnly && <Button size="icon-sm" variant="ghost" aria-label={t("markdown.toolbar.link")} title={t("markdown.toolbar.link")} onMouseDown={event => event.preventDefault()} onClick={() => activeEditor?.focus(() => editLink(), { defaultSelection: "rootEnd" })}><Link /></Button>}
    {mode !== "rich-text" && sourceRequired && <span className="lw-source-note" role="status">{t("markdown.blocks.source_required")}</span>}
    <DropdownMenu onOpenChange={open => { if (open) setSourceRequired(requiresMarkdownSource(rawMarkdown(), literalHtml)); }}>
      <DropdownMenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label={t("markdown.page.options")} />}><Ellipsis /></DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem disabled={sourceRequired} onClick={() => selectMode("rich-text")}><FileText />{t("markdown.toolbar.richText")}</DropdownMenuItem>
        <DropdownMenuItem onClick={() => selectMode("source")}><Code />{t("markdown.toolbar.source")}</DropdownMenuItem>
        {allowDiff && <DropdownMenuItem onClick={() => selectMode("diff")}><GitCompareArrows />{t("markdown.toolbar.diffMode")}</DropdownMenuItem>}
        {menuItems}
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}

export function ArtifactMarkdownEditor({ value, baseline, readOnly = false, onChange, imageUpload, imagePreview, extensions, viewModeRequest, linkSuggestions, LinkDialog, toolbarTarget, toolbarMenuItems, onOpenLink, openLinkOnClick, suppressHtmlProcessing = false, allowDiff = true, externalFrontmatter = false, serializeRichText, flushRef }: Props) {
  const theme = useSyncExternalStore(subscribeToTheme, getResolvedThemeMode, getResolvedThemeMode);
  const openLink = useRef(onOpenLink);
  openLink.current = onOpenLink;
  const editor = useRef<MDXEditorMethods>(null);
  const initial = useRef(value);
  const [firstMode] = useState<ViewMode>(() => viewModeRequest?.mode === "diff" ? "diff" : requiresMarkdownSource(value, suppressHtmlProcessing) ? "source" : viewModeRequest?.mode ?? "rich-text");
  const initialMode = useRef(firstMode);
  const lastValue = useRef(value);
  const syncSource = useRef<((value: string, previous: string) => void) | null>(null);
  const lastViewRequest = useRef(viewModeRequest);
  const mode = useRef<ViewMode>(initialMode.current);
  const currentProps = useRef({ onChange, externalFrontmatter, serializeRichText, deferred: Boolean(flushRef) });
  currentProps.current = { onChange, externalFrontmatter, serializeRichText, deferred: Boolean(flushRef) };
  /** Export the rich-text edits not yet reported (a no-op when there are none). */
  const flushEdits = useRef<() => void>(() => {});
  const publish = (next: string) => {
    if (next === lastValue.current) return;
    lastValue.current = next;
    currentProps.current.onChange(next);
  };
  const rawMarkdown = () => { flushEdits.current(); return lastValue.current; };
  const sourceExtensions = useMemo(() => [...markdownCodeTheme, EditorView.updateListener.of(update => {
    // The upstream SourceEditor reports focus/selection transactions as changes.
    // Only an actual source document edit may replace the canonical raw file.
    if (update.docChanged && !update.state.readOnly && mode.current !== "rich-text" && update.transactions.some(transaction => transaction.annotation(Transaction.userEvent))) publish(update.state.doc.toString());
  })], []);
  const requestedViewPlugin = useMemo(() => realmPlugin<{ mode: ViewMode }>({
    init(realm) {
      if (suppressHtmlProcessing) realm.pub(addSyntaxExtension$, literalHtmlSyntax);
      syncSource.current = (value, previous) => {
        if (mode.current === "rich-text" && requiresMarkdownSource(value, suppressHtmlProcessing)) realm.pub(viewMode$, "source");
        if (mode.current !== "rich-text") {
          // Source edits update the visible CodeMirror document independently of
          // markdown$. Advance that cell through the previous raw value so an
          // external edit still refreshes Diff after a user reverts a change.
          realm.pub(markdown$, previous);
          realm.pub(markdown$, value);
        }
      };
      let fingerprint: string | null = null;
      const reporter = createTypingReporter<{ state: EditorState; typed: boolean }>({ delay: MARKDOWN_TYPING_PAUSE_MS, report: edit => {
        // Serialising and exporting the whole document costs time in proportion to its size: once per pause.
        const nextFingerprint = documentFingerprint(edit.state.toJSON());
        const changed = fingerprint !== null && fingerprint !== nextFingerprint;
        fingerprint = nextFingerprint;
        if (changed && edit.typed) {
          const markdown = realm.getValue(markdown$);
          const preserved = currentProps.current.externalFrontmatter ? preserveMarkdownFrontmatter(lastValue.current, markdown) : markdown;
          publish(currentProps.current.serializeRichText?.(lastValue.current, preserved) ?? preserved);
        }
      } });
      const report = reporter.flush;
      flushEdits.current = report;
      realm.pub(createRootEditorSubscription$, root => root.registerUpdateListener(({ editorState, dirtyElements, dirtyLeaves }) => {
        if (!dirtyElements.size && !dirtyLeaves.size) return;
        const typed = !realm.getValue(muteChange$) && !realm.getValue(markdownProcessingError$);
        // An edit waits for the typing pause; a loaded or replaced text is taken at once.
        reporter.edited({ state: editorState, typed }, typed && currentProps.current.deferred);
        // SourceEditor initializes from markdown$, not markdownSourceEditorValue$.
        // Nested table editors can serialize on blur, after a view switch. Restore
        // the exact source after that flush even when there was no document edit.
        if (mode.current !== "rich-text") realm.pub(markdown$, lastValue.current);
      }));
      realm.sub(viewMode$, value => {
        report();
        mode.current = value;
        if (value === "rich-text" && requiresMarkdownSource(lastValue.current, suppressHtmlProcessing)) { realm.pub(viewMode$, "source"); return; }
        if (value !== "rich-text") realm.pub(markdown$, lastValue.current);
      });
      realm.sub(markdownProcessingError$, error => {
        if (!error) return;
        if (mode.current !== "diff") realm.pub(viewMode$, "source");
        realm.pub(markdown$, lastValue.current);
      });
    },
    update(realm, request) {
      if (request === lastViewRequest.current) return;
      lastViewRequest.current = request;
      if (request) realm.pub(viewMode$, request.mode);
    },
  }), [suppressHtmlProcessing]);
  const plugins = useMemo(() => [
    headingsPlugin(), listsPlugin(), quotePlugin(), linkPlugin(), linkDialogPlugin({ LinkDialog, linkAutocompleteSuggestions: linkSuggestions, onClickLinkCallback: onOpenLink }), appLinkNavigationPlugin({ getOpen: () => openLink.current, openOnClick: openLinkOnClick }),
    imagePlugin({ imageUploadHandler: imageUpload, imagePreviewHandler: imagePreview, ImageDialog: MarkdownImageDialog }),
    tablePlugin(), thematicBreakPlugin(), externalFrontmatter ? preservedFrontmatterPlugin() : frontmatterPlugin(),
    codeBlockPlugin({ defaultCodeBlockLanguage: "txt" }),
    viewMarkdownPlugin(),
    codeMirrorPlugin({ codeMirrorExtensions: markdownCodeTheme, codeBlockLanguages: { txt: "Text", js: "JavaScript", ts: "TypeScript", json: "JSON", python: "Python", sql: "SQL", bash: "Shell", mermaid: "Mermaid" } }),
    diffSourcePlugin({ codeMirrorExtensions: sourceExtensions, viewMode: initialMode.current, diffMarkdown: baseline }),
    requestedViewPlugin(viewModeRequest),
    ...(extensions ?? []),
    markdownShortcutPlugin(),
    markdownBlocksPlugin(),
    toolbarPlugin({ toolbarContents: () => toolbarTarget === undefined
      ? <MarkdownToolbar rawMarkdown={rawMarkdown} allowDiff={allowDiff} literalHtml={suppressHtmlProcessing} menuItems={toolbarMenuItems} />
      : toolbarTarget ? createPortal(<MarkdownToolbar rawMarkdown={rawMarkdown} showLink={false} allowDiff={allowDiff} literalHtml={suppressHtmlProcessing} menuItems={toolbarMenuItems} />, toolbarTarget) : null }),
  ], [baseline, sourceExtensions, imageUpload, imagePreview, extensions, requestedViewPlugin, viewModeRequest, linkSuggestions, LinkDialog, toolbarTarget, toolbarMenuItems, onOpenLink, openLinkOnClick, externalFrontmatter, readOnly, allowDiff, suppressHtmlProcessing]);

  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = () => flushEdits.current();
    return () => { flushRef.current = null; };
  }, [flushRef]);
  // Closing the editor reports what was typed since the last pause.
  useEffect(() => () => flushEdits.current(), []);

  useEffect(() => {
    if (value === lastValue.current) return;
    const previous = lastValue.current;
    lastValue.current = value;
    editor.current?.setMarkdown(value);
    syncSource.current?.(value, previous);
  }, [value]);

  return <div className="contents" onBlur={() => flushEdits.current()}><MDXEditor
    ref={editor}
    translation={(key, defaultValue, interpolations) => {
      const translationKey = `markdown.${key}`;
      const translated = t(translationKey, Object.fromEntries(Object.entries(interpolations ?? {}).map(([name, value]) => [name, String(value)])));
      return translated === translationKey ? defaultValue : translated;
    }}
    className={`lw-markdown-editor${toolbarTarget === undefined ? "" : " lw-markdown-external-toolbar"}${theme === "dark" ? " dark-theme" : ""}`}
    contentEditableClassName="lw-markdown-page"
    markdown={initial.current}
    trim={false}
    readOnly={readOnly}
    suppressHtmlProcessing={suppressHtmlProcessing}
    plugins={plugins}
    placeholder={t("artifact.start_writing")}
  /></div>;
}
