import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";

// The assistant's side of an app, in a document: a form built from the kit is
// read as an outline, filled field by field and submitted, the way the frame
// answers `agent.view` and `agent.use`.

type Kit = typeof import("@legalwork/app-kit");
type Agent = typeof import("@legalwork/app-kit/agent");
type ReactModule = typeof import("react");
type Root = import("react-dom/client").Root;

const dom = new Window({ url: "http://localhost/" });
const added: string[] = [];
const replaced = new Map<string, unknown>();
/** The runtime has events of its own; a document only takes its own. */
const DOCUMENT_EVENTS = ["Event", "CustomEvent", "MouseEvent", "KeyboardEvent", "InputEvent", "PointerEvent", "FocusEvent"];
let kit: Kit, agent: Agent, React: ReactModule, root: Root;
const saved: unknown[] = [];

function Intake() {
  const { Button, Checkbox, DateInput, Field, Input, MoneyInput, NumberInput, Page, Section, Select, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Textarea } = kit;
  const [name, setName] = React.useState("");
  const [form, setForm] = React.useState<string | null>(null);
  const [capital, setCapital] = React.useState<number | null>(null);
  const [born, setBorn] = React.useState<string | null>(null);
  const [exposed, setExposed] = React.useState(false);
  const [fee, setFee] = React.useState<{ amountMinor: number; currency: string } | null>(null);
  const [notes, setNotes] = React.useState("");
  const [reference, setReference] = React.useState("");
  const [opened, setOpened] = React.useState("");
  return (
    <Page title="KYC check">
      <Section title="Client">
        <Field label="Full name" required error={name ? undefined : "Enter the name."}><Input value={name} onChange={setName} /></Field>
        <Field label="Legal form"><Select value={form} onChange={setForm} options={["GmbH", "AG", "UG"]} /></Field>
        {form === "GmbH" ? <Field label="Share capital" hint="In euros."><NumberInput value={capital} onChange={setCapital} min={0} /></Field> : null}
        <Field label="Date of birth"><DateInput value={born} onChange={setBorn} /></Field>
        <Checkbox checked={exposed} onChange={setExposed} label="Politically exposed person" />
        <Field label="Fee"><MoneyInput value={fee} onChange={setFee} /></Field>
        <Field label="Notes"><Textarea value={notes} onChange={setNotes} /></Field>
        <label>Reference <input value={reference} onChange={(event) => setReference(event.target.value)} /></label>
      </Section>
      <Table>
        <TableHeader><TableRow><TableHead>Earlier check</TableHead><TableHead>Result</TableHead></TableRow></TableHeader>
        <TableBody><TableRow onClick={() => setOpened("2025")}><TableCell>2025</TableCell><TableCell>Passed</TableCell></TableRow></TableBody>
      </Table>
      {opened ? <p>Opened the check of {opened}.</p> : null}
      <p hidden>Not for anyone to read.</p>
      <Button disabled={!name} onClick={() => saved.push({ name, form, capital, born, exposed, fee, notes, reference })}>Save check</Button>
    </Page>
  );
}

beforeAll(async () => {
  // The document's globals, for as long as this file runs: what the runtime has of its own under the same
  // name (its events, its navigator) is put back afterwards, everything else is taken away again.
  const put = (key: string, value: unknown) => {
    if (!added.includes(key) && !replaced.has(key)) {
      if (key in globalThis) replaced.set(key, Reflect.get(globalThis, key));
      else added.push(key);
    }
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  for (const key of Object.getOwnPropertyNames(dom)) if (!(key in globalThis)) put(key, Reflect.get(dom, key));
  put("window", dom);
  put("document", dom.document);
  put("navigator", dom.navigator);
  for (const name of DOCUMENT_EVENTS) put(name, Reflect.get(dom, name));
  // The frame's stylesheet gives what can be clicked a pointer; this document has no stylesheet of the kit.
  const style = document.createElement("style");
  style.textContent = ".cursor-pointer { cursor: pointer; }";
  document.head.appendChild(style);
  React = await import("react");
  kit = await import("@legalwork/app-kit");
  agent = await import("@legalwork/app-kit/agent");
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  root.render(<Intake />);
  await settled();
});

afterAll(async () => {
  root.unmount();
  await settled();
  for (const key of added) Reflect.deleteProperty(globalThis, key);
  for (const [key, value] of replaced) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  await dom.happyDOM.close();
});

/** React renders on its own schedule here, as in the frame. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
const use = (params: unknown) => agent.use(params);

describe("an app as the assistant reads and fills it", () => {
  test("the outline names every field with what it takes and holds, and every button", async () => {
    const { outline, settled: atRest } = await agent.view();
    expect(atRest).toBe(true);
    expect(outline).toContain("# KYC check");
    expect(outline).toContain("## Client");
    expect(outline).toMatch(/\[f\d+\] "Full name" \(required\) · text = \(empty\) — error: Enter the name\./);
    expect(outline).toMatch(/\[f\d+\] "Legal form" · one of: "GmbH" \| "AG" \| "UG" = \(empty\)/);
    expect(outline).toMatch(/\[f\d+\] "Date of birth" · date YYYY-MM-DD = \(empty\)/);
    expect(outline).toMatch(/\[f\d+\] "Politically exposed person" · yes\/no = no/);
    expect(outline).toMatch(/\[f\d+\] "Fee" · amount in EUR = \(empty\)/);
    expect(outline).toMatch(/\[f\d+\] "Notes" · long text = \(empty\)/);
    expect(outline).toMatch(/\[n\d+\] "Reference" · text = \(empty\)/);
    expect(outline).toMatch(/columns: Earlier check \| Result/);
    expect(outline).toMatch(/\[b\d+\] row \(no name\) 2025 \| Passed/);
    expect(outline).toMatch(/\[b\d+\] button "Save check" \(disabled\)/);
    expect(outline).not.toContain("Share capital");
    expect(outline).not.toContain("Not for anyone to read");
    // The labels and the error are on their fields' lines, not repeated as text.
    expect(outline.match(/Full name/g)).toHaveLength(1);
    expect(outline.match(/Enter the name/g)).toHaveLength(1);
  });

  test("a button that is disabled is not pressed, and the app's message says why", async () => {
    const result = await use({ press: "Save check" });
    expect(result.pressed).toMatchObject({ ok: false, name: "Save check" });
    expect(result.pressed?.message).toContain("disabled");
    expect(saved).toHaveLength(0);
  });

  test("a whole form is filled in one use, in order, and submitted", async () => {
    const result = await use({
      set: {
        "Full name": "Erika Mustermann",
        "legal form": "GmbH",
        // Appears only once the legal form is chosen.
        "Share capital": 25000,
        "Date of birth": "1980-05-17",
        "Politically exposed person": true,
        Fee: { amount: 1500, currency: "EUR" },
        Notes: "Identified by passport.\nSecond line.",
        Reference: "AZ 12/26",
      },
      press: "Save check",
    });
    expect(result.applied.filter((item) => !item.ok)).toEqual([]);
    expect(result.applied.map((item) => item.value)).toEqual([
      '"Erika Mustermann"', '"GmbH"', "25000", '"1980-05-17"', "yes", "1500 EUR", '"Identified by passport.\\nSecond line."', '"AZ 12/26"',
    ]);
    expect(result.pressed).toMatchObject({ ok: true, name: "Save check" });
    expect(saved).toEqual([{
      name: "Erika Mustermann", form: "GmbH", capital: 25000, born: "1980-05-17", exposed: true,
      fee: { amountMinor: 150000, currency: "EUR" }, notes: "Identified by passport.\nSecond line.", reference: "AZ 12/26",
    }]);
    expect(result.outline).toMatch(/"Share capital" · number = 25000 — note: In euros\./);
    expect(result.outline).not.toContain("Enter the name");
  });

  test("a value a field does not take is refused with what it takes; the rest is still set", async () => {
    const result = await use({ set: { "Date of birth": "17.05.1980", "Legal form": "Verein", "Share capital": -5, Shoe: 43, Notes: "Kept." } });
    const by = Object.fromEntries(result.applied.map((item) => [item.field, item]));
    expect(by["Date of birth"]).toMatchObject({ ok: false, value: '"1980-05-17"' });
    expect(by["Date of birth"]?.message).toContain("YYYY-MM-DD");
    expect(by["Legal form"]?.message).toContain('The choices are: "GmbH", "AG", "UG"');
    expect(by["Share capital"]?.message).toContain("from 0");
    expect(by.Shoe?.message).toContain('There is no field "Shoe"');
    expect(by.Notes).toMatchObject({ ok: true, value: '"Kept."' });
    expect(result.pressed).toBeNull();
  });

  test("a row that can be clicked is pressed by its reference", async () => {
    const ref = /\[(b\d+)\] row/.exec((await agent.view()).outline)?.[1];
    expect(ref).toBeDefined();
    const result = await use({ press: ref });
    expect(result.pressed).toMatchObject({ ok: true });
    expect(result.outline).toContain("Opened the check of 2025.");
  });
});
