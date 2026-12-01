import { Canvas, computed, Scroll, signal, Text, View } from "nsh";
import { DatePicker } from "nsh/base";
import type { DatePickerValue } from "nsh/base";
import { composerText } from "../state";
import { palette, radii, space, textLineHeight, textSize } from "../theme";
import { Button, SegmentedTabs } from "../ui/primitives";
import { pushToast } from "../ui/overlays";
import { tr } from "../i18n";
import type { FigureSpec } from "./figureSpec";

type RecordRow = Record<string, unknown>;
type FollowUp = (prompt: string) => void;

function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "true" : "false";
  return JSON.stringify(value);
}

function number(value: unknown): number {
  const result = typeof value === "number" ? value : Number(value);
  return Number.isFinite(result) ? result : 0;
}

function rowsOf(spec: Record<string, unknown>): RecordRow[] {
  if (!Array.isArray(spec.rows)) return [];
  if (spec.rows.every(row => row && typeof row === "object" && !Array.isArray(row))) return spec.rows as RecordRow[];
  const columns = Array.isArray(spec.columns) ? spec.columns.map(text) : [];
  return (spec.rows as unknown[]).flatMap(row => {
    if (!Array.isArray(row) || columns.length === 0) return [];
    return [Object.fromEntries(columns.map((column, index) => [column, row[index] ?? null]))];
  });
}

function chartSpecOf(spec: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(spec.charts)) return [spec];
  return spec.charts.flatMap(chart => (chart && typeof chart === "object" ? [chart as Record<string, unknown>] : []));
}

function chartType(spec: Record<string, unknown>): string {
  const nested = spec.spec && typeof spec.spec === "object" ? (spec.spec as Record<string, unknown>) : spec;
  return text(nested.type || spec.kind) || "bar";
}

function seriesFor(spec: Record<string, unknown>, rows: RecordRow[], xKey: string): string[] {
  const nested = spec.spec && typeof spec.spec === "object" ? (spec.spec as Record<string, unknown>) : spec;
  if (Array.isArray(nested.y)) return nested.y.map(text).filter(Boolean);
  if (typeof nested.y === "string") return [nested.y];
  const first = rows[0] ?? {};
  return Object.keys(first).filter(key => key !== xKey && typeof first[key] === "number");
}

function chartRows(spec: Record<string, unknown>): { rows: RecordRow[]; xKey: string; series: string[] } {
  const rows = rowsOf(spec);
  const nested = spec.spec && typeof spec.spec === "object" ? (spec.spec as Record<string, unknown>) : spec;
  const filter = text(spec.filterColumn);
  const filtered = filter ? rows.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => key !== filter))) : rows;
  const first = filtered[0] ?? {};
  const xKey = text(nested.x || nested.category || nested.label) || Object.keys(first).find(key => typeof first[key] !== "number") || Object.keys(first)[0] || "";
  return { rows: filtered, xKey, series: seriesFor(spec, filtered, xKey) };
}

function paletteSeries(): string[] {
  const p = palette();
  return [p.accent, p.brandWarm, p.success, p.warning, p.danger, p.accentBorder, p.textSecondary];
}

function FigureTitle(props: { title: string; description?: string }) {
  return (
    <View style={{ gap: 2 }}>
      {props.title ? <Text style={{ color: palette().text, fontSize: textSize(15), lineHeight: textLineHeight(15, 1.3), fontWeight: "600" }}>{props.title}</Text> : null}
      {props.description ? <Text style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4) }}>{props.description}</Text> : null}
    </View>
  );
}

function FollowUpButton(props: { spec: Record<string, unknown>; row?: RecordRow; onFollowUp: FollowUp }) {
  const question = text(props.spec.followUp);
  if (!question) return null;
  return (
    <Button
      label={question}
      size="xs"
      variant="ghost"
      onPress={() => {
        const suffix = props.row ? `\nSelected values: ${JSON.stringify(props.row)}` : "";
        props.onFollowUp(`${question}${suffix}`);
      }}
    />
  );
}

function ChartCanvas(props: { spec: Record<string, unknown>; rows: RecordRow[]; xKey: string; series: string[] }) {
  const type = chartType(props.spec);
  const nested = props.spec.spec && typeof props.spec.spec === "object" ? (props.spec.spec as Record<string, unknown>) : props.spec;
  const height = Math.max(150, Math.min(360, number(props.spec.height) || 220));
  return (
    <Canvas
      accessibilityLabel={`visualize-${type}`}
      style={{ height, alignSelf: "stretch" }}
      draw={(cx, size) => {
        const rows = props.rows;
        const keys = props.series;
        if (!size.width || !size.height || !rows.length) return;
        const colors = paletteSeries();
        const p = palette();
        const left = 42;
        const right = 8;
        const top = 12;
        const bottom = 26;
        const width = Math.max(20, size.width - left - right);
        const plotHeight = Math.max(20, size.height - top - bottom);
        const values = rows.flatMap(row => keys.map(key => number(row[key])));
        const min = Math.min(0, ...values);
        const max = Math.max(1, ...values);
        const y = (value: number) => top + plotHeight - ((value - min) / (max - min || 1)) * plotHeight;
        cx.font = "11px sans-serif";
        cx.fillStyle = p.textMuted;
        cx.strokeStyle = p.borderSubtle;
        cx.lineWidth = 1;
        for (let tick = 0; tick < 4; tick += 1) {
          const value = min + ((max - min) * tick) / 3;
          const lineY = y(value);
          cx.beginPath();
          cx.moveTo(left, lineY);
          cx.lineTo(size.width - right, lineY);
          cx.stroke();
          cx.fillText(Math.round(value * 100) / 100 + "", 2, lineY + 4);
        }
        if (type === "pie" || type === "donut" || type === "funnel") {
          const values = rows.map(row => Math.max(0, number(row[keys[0] ?? "value"])));
          const total = values.reduce((sum, value) => sum + value, 0) || 1;
          if (type === "funnel") {
            const maxValue = Math.max(1, ...values);
            values.forEach((value, index) => {
              const barWidth = (width * value) / maxValue;
              const barY = top + index * (plotHeight / Math.max(1, values.length));
              cx.fillStyle = colors[index % colors.length];
              cx.fillRect(left + (width - barWidth) / 2, barY + 2, barWidth, Math.max(8, plotHeight / values.length - 6));
              cx.fillStyle = p.textMuted;
              cx.fillText(text(rows[index]?.[props.xKey]).slice(0, 18), 2, barY + 14);
            });
          } else {
            const radius = Math.min(width, plotHeight) / 2 - 8;
            const centerX = left + width / 2;
            const centerY = top + plotHeight / 2;
            let angle = -Math.PI / 2;
            values.forEach((value, index) => {
              const sweep = (value / total) * Math.PI * 2;
              cx.beginPath();
              cx.moveTo(centerX, centerY);
              cx.arc(centerX, centerY, radius, angle, angle + sweep);
              cx.closePath();
              cx.fillStyle = colors[index % colors.length];
              cx.fill();
              angle += sweep;
            });
            if (type === "donut") {
              cx.beginPath();
              cx.arc(centerX, centerY, radius * 0.56, 0, Math.PI * 2);
              cx.fillStyle = p.canvas;
              cx.fill();
            }
          }
          return;
        }
        const slot = width / Math.max(1, rows.length);
        if (type === "bar" || type === "horizontalBar" || type.includes("stackedBar")) {
          rows.forEach((row, index) => {
            let offset = 0;
            keys.forEach((key, seriesIndex) => {
              const value = number(row[key]);
              const stacked = type.includes("stacked");
              const barWidth = Math.max(3, (slot * 0.72) / (stacked ? 1 : Math.max(1, keys.length)) - 2);
              const x = left + index * slot + slot * 0.14 + (stacked ? 0 : seriesIndex * (slot * 0.72) / Math.max(1, keys.length));
              const barTop = y(stacked ? offset + value : Math.max(0, value));
              cx.fillStyle = colors[seriesIndex % colors.length];
              cx.fillRect(x, barTop, barWidth, Math.max(1, y(stacked ? offset : 0) - barTop));
              offset += value;
            });
          });
        } else {
          keys.forEach((key, seriesIndex) => {
            cx.strokeStyle = colors[seriesIndex % colors.length];
            cx.lineWidth = 2;
            cx.beginPath();
            rows.forEach((row, index) => {
              const px = left + slot * index + slot / 2;
              const py = y(number(row[key]));
              if (index === 0) cx.moveTo(px, py);
              else cx.lineTo(px, py);
            });
            cx.stroke();
            rows.forEach((row, index) => {
              cx.fillStyle = colors[seriesIndex % colors.length];
              cx.beginPath();
              cx.arc(left + slot * index + slot / 2, y(number(row[key])), 3, 0, Math.PI * 2);
              cx.fill();
            });
          });
        }
        cx.fillStyle = p.textMuted;
        const step = Math.max(1, Math.ceil(rows.length / Math.max(1, Math.floor(width / 64))));
        rows.forEach((row, index) => {
          if (index % step === 0) cx.fillText(text(row[props.xKey]).slice(0, 10), left + index * slot, size.height - 6);
        });
      }}
    />
  );
}

function NativeChart(props: { spec: Record<string, unknown>; caption: string; onFollowUp: FollowUp }) {
  const data = chartRows(props.spec);
  const selected = signal(-1);
  const title = text(props.spec.title);
  return (
    <View style={{ gap: space.sm }} accessibilityLabel={`native-figure-${chartType(props.spec)}`}>
      <FigureTitle title={title} description={text(props.spec.description) || text(props.spec.summary)} />
      {data.rows.length && data.series.length ? <ChartCanvas spec={props.spec} {...data} /> : <EmptyFigure />}
      {data.rows.length ? (
        <Scroll horizontal scrollbar={false} style={{ maxWidth: "100%" }}>
          <View style={{ flexDirection: "row", gap: space.xs }}>
            {data.rows.map((row, index) => (
              <Button
                label={text(row[data.xKey]) || String(index + 1)}
                size="xs"
                variant={selected() === index ? "primary" : "ghost"}
                onPress={() => selected.set(index)}
              />
            ))}
          </View>
        </Scroll>
      ) : null}
      <FollowUpButton spec={props.spec} row={selected() >= 0 ? data.rows[selected()] : undefined} onFollowUp={props.onFollowUp} />
    </View>
  );
}

function EmptyFigure() {
  return <Text style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4) }}>No observations</Text>;
}

function NativeTable(props: { spec: Record<string, unknown>; caption: string; onFollowUp: FollowUp }) {
  const rows = rowsOf(props.spec);
  const columns = Array.isArray(props.spec.columns) ? props.spec.columns.map(text) : Object.keys(rows[0] ?? {});
  const selected = signal(-1);
  return (
    <View style={{ gap: space.xs }}>
      <FigureTitle title={text(props.spec.title) || props.caption} description={text(props.spec.description)} />
      <Scroll horizontal scrollbar={false} style={{ maxWidth: "100%" }}>
        <View style={{ minWidth: 420, borderWidth: 1, borderColor: palette().borderSubtle, borderRadius: radii.md, overflow: "hidden" }}>
          <View style={{ flexDirection: "row", backgroundColor: palette().surfaceTertiary }}>
            {columns.map(column => <Text style={{ flex: 1, minWidth: 120, padding: space.sm, color: palette().textMuted, fontSize: textSize(11), fontWeight: "600" }}>{column}</Text>)}
          </View>
          {rows.map((row, index) => <View style={{ flexDirection: "row", backgroundColor: selected() === index ? palette().accentSoft : "transparent", borderTopWidth: 1, borderTopColor: palette().borderSubtle }} onPress={() => selected.set(index)}>
            {columns.map(column => <Text style={{ flex: 1, minWidth: 120, padding: space.sm, color: palette().text, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.35) }}>{text(row[column]) || "—"}</Text>)}
          </View>)}
        </View>
      </Scroll>
      <FollowUpButton spec={props.spec} row={selected() >= 0 ? rows[selected()] : undefined} onFollowUp={props.onFollowUp} />
    </View>
  );
}

function NativeTabs(props: { spec: Record<string, unknown>; caption: string; onFollowUp: FollowUp }) {
  const panels = Array.isArray(props.spec.panels)
    ? props.spec.panels.filter(panel => panel && typeof panel === "object") as RecordRow[]
    : Array.isArray(props.spec.layers)
      ? props.spec.layers.filter(layer => layer && typeof layer === "object").map(layer => ({
          ...(layer as RecordRow),
          title: (layer as RecordRow).title || (layer as RecordRow).name,
          text: (layer as RecordRow).text || (layer as RecordRow).summary,
          fields: (layer as RecordRow).path ? [{ label: "Path", value: (layer as RecordRow).path }] : undefined,
          outline: Array.isArray((layer as RecordRow).modules)
            ? ((layer as RecordRow).modules as unknown[]).map(module => ({ title: text(module), summary: "Representative module" }))
            : undefined,
        }))
      : [];
  const selected = signal(0);
  const variantSelected = signal(0);
  const panel = computed<RecordRow>(() => panels[selected()] ?? {});
  const options = panels.map((entry, index) => ({ value: String(index), label: text(entry.title) || `Panel ${index + 1}` }));
  const variants = computed<RecordRow[]>(() =>
    Array.isArray(panel().variants)
      ? (panel().variants as unknown[]).filter(variant => variant && typeof variant === "object") as RecordRow[]
      : [],
  );
  const activeVariant = computed<RecordRow>(() => variants()[Math.min(variantSelected(), Math.max(0, variants().length - 1))] ?? {});
  return (
    <View style={{ gap: space.sm }}>
      <FigureTitle title={props.caption || text(props.spec.title)} description={text(props.spec.description)} />
      <SegmentedTabs
        value={String(selected())}
        options={options}
        onChange={value => {
          variantSelected.set(0);
          selected.set(Number(value));
        }}
      />
      <View style={{ gap: space.sm, padding: space.md, borderRadius: radii.md, backgroundColor: palette().surfaceTertiary }}>
        <Text style={{ color: palette().text, fontSize: textSize(14), fontWeight: "600" }}>{text(panel().title)}</Text>
        {text(panel().text) ? <Text style={{ color: palette().textSecondary, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.45) }}>{text(panel().text)}</Text> : null}
        {variants().length ? (
          <View style={{ gap: space.xs }}>
            <SegmentedTabs
              value={String(Math.min(variantSelected(), variants().length - 1))}
              options={variants().map((variant, index) => ({ value: String(index), label: text(variant.label) || `Option ${index + 1}` }))}
              onChange={value => variantSelected.set(Number(value))}
            />
            <View style={{ gap: space.xs, padding: space.sm, borderRadius: radii.sm, backgroundColor: palette().canvas }}>
              {Array.isArray(activeVariant().steps)
                ? (activeVariant().steps as unknown[]).map((step, index) => (
                    <Text style={{ color: palette().textSecondary, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4) }}>
                      {`${index + 1}. ${text(step)}`}
                    </Text>
                  ))
                : null}
              {text(activeVariant().detail) ? <Text style={{ color: palette().text, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4) }}>{text(activeVariant().detail)}</Text> : null}
            </View>
          </View>
        ) : null}
        {Array.isArray(panel().nodes) ? <View style={{ gap: space.xs }}>{(panel().nodes as unknown[]).map((node, index) => <View style={{ padding: space.sm, borderWidth: 1, borderColor: palette().borderSubtle, borderRadius: radii.sm }}><Text style={{ color: palette().text, fontSize: textSize(12), fontWeight: "600" }}>{text((node as RecordRow)?.title) || text(node)}</Text><Text style={{ color: palette().textMuted, fontSize: textSize(11) }}>{text((node as RecordRow)?.caption)}</Text></View>)}</View> : null}
        {Array.isArray(panel().outline) ? <View style={{ gap: space.xs }}>{(panel().outline as unknown[]).map((item, index) => <Text style={{ color: palette().textSecondary, fontSize: textSize(12) }}>{`${index + 1}. ${text((item as RecordRow)?.title)} — ${text((item as RecordRow)?.summary)}`}</Text>)}</View> : null}
        {panel().progress && typeof panel().progress === "object" ? <View style={{ gap: space.xs }}><Text style={{ color: palette().textSecondary, fontSize: textSize(12) }}>{text((panel().progress as RecordRow).label)}</Text><View style={{ height: 6, borderRadius: radii.pill, backgroundColor: palette().borderSubtle }}><View style={{ width: `${Math.max(0, Math.min(1, number((panel().progress as RecordRow).value) / Math.max(1, number((panel().progress as RecordRow).max)))) * 100}%`, height: 6, borderRadius: radii.pill, backgroundColor: palette().accent }} /></View></View> : null}
        {Array.isArray(panel().fields) ? <View style={{ gap: space.xs }}>{(panel().fields as unknown[]).map(field => <Text style={{ color: palette().textSecondary, fontSize: textSize(12) }}>{`${text((field as RecordRow)?.label)}${text((field as RecordRow)?.value) ? ` · ${text((field as RecordRow)?.value)}` : ""}`}</Text>)}</View> : null}
        {Array.isArray(panel().rows) ? <NativeTable spec={panel()} caption="" onFollowUp={props.onFollowUp} /> : null}
      </View>
      <FollowUpButton spec={panel()} onFollowUp={props.onFollowUp} />
    </View>
  );
}

function NativeCalendar(props: { spec: Record<string, unknown>; caption: string; onFollowUp: FollowUp }) {
  const initial = props.spec.anchor || props.spec.date;
  const value = signal<DatePickerValue>(typeof initial === "string" ? initial : null);
  const events = Array.isArray(props.spec.events) ? props.spec.events.filter(event => event && typeof event === "object") as RecordRow[] : [];
  return (
    <View style={{ gap: space.sm }}>
      <FigureTitle title={text(props.spec.title) || props.caption} description={text(props.spec.timeZone)} />
      <DatePicker value={value()} onChange={({ value: next }) => value.set(next)} cleanable trigger={<View style={{ minHeight: 32, paddingHorizontal: space.md, borderWidth: 1, borderColor: palette().border, borderRadius: radii.sm, justifyContent: "center" }}><Text style={{ color: value() ? palette().text : palette().textMuted, fontSize: textSize(12) }}>{text(value()) || "Choose a date"}</Text></View>} />
      {events.length ? events.map((event, index) => <View style={{ flexDirection: "row", gap: space.sm, padding: space.sm, borderRadius: radii.sm, backgroundColor: palette().surfaceTertiary }}><Text style={{ width: 82, color: palette().accent, fontSize: textSize(11) }}>{text(event.start).replace("T", " ")}</Text><View style={{ flex: 1 }}><Text style={{ color: palette().text, fontSize: textSize(12), fontWeight: "600" }}>{text(event.title)}</Text><Text style={{ color: palette().textMuted, fontSize: textSize(11) }}>{text(event.detail)}</Text></View></View>) : <EmptyFigure />}
      <FollowUpButton spec={props.spec} onFollowUp={props.onFollowUp} />
    </View>
  );
}

function NativeList(props: { spec: Record<string, unknown>; caption: string; onFollowUp: FollowUp }) {
  const kind = text(props.spec.kind);
  const rows = rowsOf(props.spec);
  const errorFrames = (props.spec.error && typeof props.spec.error === "object" && Array.isArray((props.spec.error as RecordRow).frames)) ? (props.spec.error as RecordRow).frames as unknown[] : [];
  const list = Array.isArray(props.spec.spans) ? props.spec.spans as unknown[] : errorFrames.length ? errorFrames : Array.isArray(props.spec.frames) ? props.spec.frames as unknown[] : rows;
  return (
    <View style={{ gap: space.sm }}>
      <FigureTitle title={text(props.spec.title) || props.caption} description={text(props.spec.description)} />
      <View style={{ gap: space.xs }}>
        {list.map((entry, index) => {
          const record = entry && typeof entry === "object" ? entry as RecordRow : {};
          const label = text(record.name || record.title || record.function || record.id) || `Step ${index + 1}`;
          const detail = text(record.summary || record.file || record.service || record.message || record.durationMs);
          return <View style={{ padding: space.sm, borderRadius: radii.sm, borderWidth: 1, borderColor: palette().borderSubtle, backgroundColor: palette().surfaceTertiary }}><Text style={{ color: palette().text, fontSize: textSize(12), fontWeight: "600" }}>{label}</Text><Text style={{ color: palette().textMuted, fontSize: textSize(11) }}>{detail}</Text></View>;
        })}
      </View>
      <FollowUpButton spec={props.spec} onFollowUp={props.onFollowUp} />
    </View>
  );
}

function NativeSpec(props: { figure: FigureSpec; onFollowUp: FollowUp }) {
  const kind = text(props.figure.spec.kind);
  if (kind === "table") return <NativeTable spec={props.figure.spec} caption={props.figure.caption} onFollowUp={props.onFollowUp} />;
  if (kind === "tabs" || kind === "layers") return <NativeTabs spec={props.figure.spec} caption={props.figure.caption} onFollowUp={props.onFollowUp} />;
  if (kind === "calendar") return <NativeCalendar spec={props.figure.spec} caption={props.figure.caption} onFollowUp={props.onFollowUp} />;
  if (["request-waterfall", "flame-chart", "stack-trace", "sankey"].includes(kind)) return <NativeList spec={props.figure.spec} caption={props.figure.caption} onFollowUp={props.onFollowUp} />;
  return chartSpecOf(props.figure.spec).map(chart => <NativeChart spec={chart} caption={props.figure.caption} onFollowUp={props.onFollowUp} />);
}

export function NativeFigure(props: { figureKey: string; figures: FigureSpec[]; onFollowUp: FollowUp; testID?: string }) {
  return (
    <View testID={props.testID} accessibilityLabel={`native-figure-${props.figureKey}`} style={{ gap: space.lg, width: "100%", padding: space.md, borderRadius: radii.md, borderWidth: 1, borderColor: palette().borderSubtle, backgroundColor: palette().canvas }}>
      {props.figures.map(figure => <View style={{ gap: space.sm }}><If when={Boolean(figure.caption)}><Text style={{ color: palette().text, fontSize: textSize(14), lineHeight: textLineHeight(14, 1.35), fontWeight: "600" }}>{figure.caption}</Text></If><NativeSpec figure={figure} onFollowUp={props.onFollowUp} /></View>)}
    </View>
  );
}

export function nativeFollowUp(prompt: string): void {
  const value = prompt.trim();
  if (!value) return;
  composerText.set(value);
  pushToast(tr("nativeUi.askReady"), "info");
}
