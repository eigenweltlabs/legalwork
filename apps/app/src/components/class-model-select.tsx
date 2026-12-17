import { useId, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Info } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { t } from "@/i18n";
import type { ClassPicker, ModelPickerStartup } from "@/react-app/kernel/use-class-picker";
import { ProviderIcon } from "@/react-app/design-system/provider-icon";
import { groupModels, sameModel, stops, type Candidate } from "@/react-app/kernel/model-routing";
import "./class-model-select.css";

function positionStyle(position: number): CSSProperties & { "--lw-position": number } {
  return { "--lw-position": position / 2 };
}

function Dial({ position, dragging }: { position: number; dragging: boolean }) {
  return <span aria-hidden="true" className="lw-model-dial" style={positionStyle(position)} data-dragging={dragging}>
    <span className="lw-dial-arc" />
    <span className="lw-dial-knob" />
  </span>;
}

export function StartingModelSelect({ position, retry }: ModelPickerStartup) {
  if (retry) return <button type="button" className="lw-model-pill px-2" onClick={retry}>
    {t("provider_auth.refresh_models")}
  </button>;
  const label = t("provider_auth.loading_models");
  return <button type="button" className="lw-model-pill" disabled aria-busy="true" aria-label={label} title={label}>
    {position === undefined ? <span className="size-[30px] rounded-full bg-gray-3 motion-safe:animate-pulse" />
      : <Dial position={position} dragging={false} />}
  </button>;
}

function difficultyLabels() {
  return [t("model_select.low"), t("model_select.default"), t("model_select.high")];
}

function DifficultyIcon({ model }: { model: Candidate }) {
  const tier = model.routing?.tier ?? model.routing?.displayTier;
  const position = tier ? stops.indexOf(tier) : -1;
  const difficulty = tier && t("model_select.difficulty_detail", { level: difficultyLabels()[position] });
  const label = [difficulty, !model.routing?.tier && t("model_select.manual_only")].filter(Boolean).join(" · ");
  return <span className="lw-row-dial" role="img" aria-label={label} title={label}>
    {position < 0 ? <span className="lw-unclassified" /> : <Dial position={position} dragging={false} />}
  </span>;
}

function Track({ picker, drag, children }: {
  picker: ClassPicker; drag: number | null; children: ReactNode;
}) {
  const position = drag ?? picker.index;
  return <span className="lw-model-track" style={positionStyle(position)}
    data-hot={position > 1} data-dragging={drag !== null}>
    <span className="lw-model-rail" aria-hidden="true">
      <span className="lw-model-fill">
        <span className="lw-model-heat">
          {position > 1 && sparks.map((spark, i) => <i key={i} style={spark} />)}
        </span>
      </span>
      {stops.map((tier, i) => <span className="lw-model-dot" key={tier} data-unavailable={!picker.enabled[i]} />)}
      <span className="lw-model-thumb" />
    </span>
    {children}
  </span>;
}

// Different paths, sizes and phases keep the rising embers from moving in rows.
const sparks = Array.from({ length: 22 }, (_, i) => ({
  left: (3 + (i * 37.17) % 87) + "%",
  width: (.9 + i * 1.17 % 1.7) + "px",
  "--drift": (i * 7.7 % 14 - 5) + "px",
  animationDelay: -(i * 1.73 % 3) + "s",
  animationDuration: (1.45 + i * .73 % 1.6) + "s",
}));

function Slider({ picker, slider, drag, setDrag }: {
  picker: ClassPicker;
  slider: RefObject<HTMLInputElement | null>;
  drag: number | null;
  setDrag: (value: number | null) => void;
}) {
  const { index, enabled, slide } = picker;
  const labels = difficultyLabels();
  const positions = [0, 1, 2].filter(i => enabled[i]);
  const first = positions[0];
  const last = positions[positions.length - 1];
  const pointer = useRef<{ id: number; x: number; start: number; scale: number } | null>(null);
  function position(x: number) {
    const p = pointer.current;
    return p ? Math.min(last, Math.max(first, p.start + (x - p.x) * p.scale)) : index;
  }
  function cancelDrag() {
    pointer.current = null;
    setDrag(null);
  }
  return <>
    <Track picker={picker} drag={drag}>
      <input ref={slider} type="range" min={first} max={last} step="1" value={index}
        aria-label={t("model_select.difficulty")} aria-valuetext={labels[index] + ", " + picker.current.title}
        onChange={event => { if (!pointer.current) slide(event.currentTarget.valueAsNumber); }}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return;
          event.preventDefault();
          const input = event.currentTarget;
          input.focus({ preventScroll: true });
          input.setPointerCapture(event.pointerId);
          const rect = input.getBoundingClientRect();
          const scale = 2 / (rect.width - rect.height);
          const start = (event.clientX - rect.left - rect.height / 2) * scale;
          // Preserve the grab offset so a drag on the edge of the thumb never jumps.
          pointer.current = { id: event.pointerId, x: event.clientX, scale,
            start: Math.abs(start - index) < rect.height * scale / 2 ? index : start };
        }}
        onPointerMove={event => {
          const p = pointer.current;
          if (p?.id === event.pointerId && (drag !== null || Math.abs(event.clientX - p.x) > 2))
            setDrag(position(event.clientX));
        }}
        onPointerUp={event => {
          if (pointer.current?.id !== event.pointerId) return;
          const target = Math.round(position(event.clientX));
          cancelDrag();
          if (enabled[target] && target !== index) slide(target);
        }}
        onLostPointerCapture={cancelDrag} onPointerCancel={cancelDrag}
        onKeyDown={event => {
          const pos = positions.indexOf(index);
          const keys: Record<string, number> = {
            ArrowRight: pos + 1, ArrowUp: pos + 1, ArrowLeft: pos - 1, ArrowDown: pos - 1,
            Home: 0, End: positions.length - 1,
          };
          if (!Object.hasOwn(keys, event.key)) return;
          event.preventDefault();
          slide(positions[keys[event.key]]);
        }} />
    </Track>
    <div className="lw-model-labels">
      {labels.map((label, i) => <button type="button" key={stops[i]} disabled={!enabled[i]}
        aria-pressed={i === index} onClick={() => slide(i)}>{label}</button>)}
    </div>
  </>;
}

export function ClassModelSelect({ picker, open, onOpenChange, disabled, children }: {
  picker: ClassPicker;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const [list, setList] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const infoId = useId();
  const [drag, setDrag] = useState<number | null>(null);
  const showList = list || picker.manual;
  const [search, setSearch] = useState("");
  const name = useRef<HTMLButtonElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const query = search.trim().toLowerCase();
  const groups = open && showList ? groupModels(picker.options, query) : [];

  function changeOpen(next: boolean) {
    if (!next) { setInfoOpen(false); setDrag(null); setList(false); setSearch(""); }
    onOpenChange(next);
  }
  function back() {
    setList(false);
    setSearch("");
    requestAnimationFrame(() => name.current?.focus());
  }

  return <>
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger type="button" className={picker.manual ? "lw-model-pill lw-model-manual" : "lw-model-pill"} disabled={disabled}
        aria-label={t("model_select.change_model") + ", " + picker.current.title} aria-keyshortcuts="Meta+Alt+/"
        title={picker.manual ? picker.current.title : t("model_select.difficulty")}>
        {picker.manual
          ? <><span>{picker.current.title}</span><ChevronDown size={13} /></>
          : <Dial position={drag ?? picker.index} dragging={drag !== null} />}
      </PopoverTrigger>
      <PopoverContent initialFocus={picker.manual ? searchInput : slider} side="top" align="end" sideOffset={8} className="lw-class-picker" data-list={showList} aria-label={t("model_select.select_model")}>
        {showList ? <>
          <div className="lw-model-search">
            {!picker.manual && <button type="button" onClick={back} aria-label={t("model_select.back")}><ChevronLeft size={16} /></button>}
            <input ref={searchInput} autoFocus value={search} placeholder={t("model_select.select_model")}
              aria-label={t("model_select.search_models")} onChange={event => setSearch(event.currentTarget.value)} />
          </div>
          <div className="lw-model-list">
            {picker.manual && !query && <button type="button" className="lw-model-defaults" onClick={() => { picker.slide(picker.index); changeOpen(false); }}>
              <Dial position={picker.index} dragging={false} />
              <span>{t("model_select.use_defaults")}<small>{picker.automatic.title}</small></span>
            </button>}
            {groups.map(group => <section key={group.id} aria-label={group.name}>
              <div className="lw-model-provider" aria-hidden="true">
                <ProviderIcon providerId={group.id} providerName={group.name} size={14} />
                <span>{group.name}</span>
              </div>
              {group.items.map(m => <button type="button" key={m.modelID}
                onClick={() => {
                  if (!picker.manual || !sameModel(m, picker.current)) picker.select(m);
                  changeOpen(false);
                }} aria-pressed={picker.manual && sameModel(m, picker.current)}>
                <span className="lw-model-row-name">{m.title}</span>
                {picker.manual && sameModel(m, picker.current) && <Check size={14} strokeWidth={1.8} />}
                {m.providerID === "eigenwelt" && <DifficultyIcon model={m} />}
              </button>)}
            </section>)}
            {!groups.length && <p>{t("model_select.no_results")}</p>}
          </div>
        </> : <>
          <div className="lw-model-top">
            <h2>{t("model_select.difficulty")}</h2>
          </div>
          <Slider picker={picker} slider={slider} drag={drag} setDrag={setDrag} />
          <div className="lw-model-footer">
            <button type="button" className="lw-model-info" aria-label={t("model_select.how_chosen")}
              aria-expanded={infoOpen} aria-controls={infoId} onClick={() => setInfoOpen(value => !value)}>
              <Info size={15} strokeWidth={1.65} />
            </button>
            <button type="button" className="lw-model-name lw-model-current" onClick={() => setList(true)} ref={name}>
              <span>{picker.current.title}</span><ChevronRight size={14} strokeWidth={1.6} />
            </button>
          </div>
          <p id={infoId} hidden={!infoOpen} className="lw-model-how">{t("model_select.selection_explanation")}</p>
        </>}
      </PopoverContent>
    </Popover>
    {picker.manual && children}
  </>;
}
