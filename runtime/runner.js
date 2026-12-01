// A form's workflow, run in a page beside its PDF. The workflow is a Stride program (docs/grammar.md), compiled
// to bytecode; the virtual machine (runtime/vm.mjs) runs it on the person's answers and says which questions it
// reaches and what goes into each box. The runner shows those questions one at a time, each in the words its
// program gives it, and puts each answer into the PDF's own boxes as the person goes. What they type stays on
// their device.
//
// The language says what is asked and what goes where; how it is shown and how a person moves through it are the
// runner's. The page that hosts it gives the boxes (box, read, show).
import { boxValues, faultWords, load, run, stringOf } from "./vm.mjs";
import { threadedRun } from "./runner-thread.mjs";
// The page is the host here: it stops a run that goes on too long, so a program that never ends does not freeze it.
const PAGE_LIMIT = 100_000_000;

const blank = (v) => v == null || v === "" || (Array.isArray(v) && !v.length);

// The compiled workflow, from the bytes of its file.
const sources = new WeakMap();
export function workflow(bytes) {
  const program = load(bytes);
  sources.set(program, new Uint8Array(bytes).slice());
  return program;
}
// Additive host presentation contract; bytecode and execution are unchanged.
export const PRESENTATION_VERSION = 1;
export const WORKER_VERSION = 1;

// box(field, value): puts a value in one of the PDF's boxes (an export value or "Off" for a check box or a radio
// group); read(field): what the box holds now; show(field): brings the box into view and outlines it; unshow():
// no box outlined (a question that writes none, such as "another?"). onRun(result), when given, is told of each run
// that fills the boxes: its prints and its fault.
// Optional host hooks (presentation contract 1): onStart() returns an opaque token
// passed to onRun(result, token). presentation.text(english, variables), .words(key,
// part, original) and .check(step, message, index) change wording only. onRender gets
// {panel, result, at, step}; a final/fault page has step:null. onChange also receives
// {edited}, false when opening/recomputing did not edit an answer. Existing calls,
// result semantics and bytecode remain unchanged when these hooks are omitted.
// worker:true runs in a dedicated on-device worker (load with workflow(bytes)).
// write() then gives a Promise; a superseded run resolves null. No older result is
// delivered. A transport/host failure is result.error, separately from VM faults.
export function questions(p, { box, read, show, unshow, saved = {}, onChange, onToggle, onRun, onStart, onRender, presentation = {}, worker = false, today = null }) {
  const answers = { ...saved };
  const text = (english, vars = {}) => presentation.text?.(english, vars)
    ?? english.replace(/\{(\w+)\}/g, (match, key) => vars[key] ?? match);
  const word = (key, part, original = "") => presentation.words?.(key, part, original) ?? original;
  // A question the person has not answered here starts from what its box already holds, when the box takes the
  // answer as it is.
  for (const l of p.links) {
    if (!l.direct || l.key in answers) continue;
    const v = read(p.boxes[l.box].name);
    if (!blank(v)) answers[l.key] = v;
  }

  // Every box the program can write, written from one run: what this run does not write is emptied.
  let latest = null, pending = false, generation = 0, job = null;
  const busy = () => panel.querySelectorAll("button.next").forEach(button => { button.disabled = pending; });
  function deliver(result, token) {
    latest = result;
    pending = false;
    if (!result.fault && !result.error) for (const [field, value] of Object.entries(boxValues(p, result.writes))) box(field, value);
    onRun?.(result, token);
    busy();
  }
  function write({ edited = false } = {}) {
    const token = onStart?.();
    if (worker) {
      const current = ++generation;
      job?.cancel();
      pending = true;
      busy();
      onChange?.(answers, { edited });
      job = threadedRun(sources.get(p), answers, { today, limit: PAGE_LIMIT });
      return job.promise.catch(error => ({
        steps: (latest?.steps ?? []).map(step => ({ ...step, failed: [], unreadable: null })),
        writes: new Map(), prints: [], fault: null, error: error.message,
      }))
        .then(result => {
          if (!result || current !== generation) return null;
          deliver(result, token);
          const shown = panel.querySelector("input[data-question],textarea[data-question],.options[data-question]")?.dataset.question;
          if (!shown || !result.steps.some(step => step.key === shown)) render();
          return result;
        });
    }
    const result = run(p, answers, { today, limit: PAGE_LIMIT });
    // A run that stopped part-way would empty every box after the place it stopped: the boxes are left as they
    // were, and the panel says so (render).
    deliver(result, token);
    onChange?.(answers, { edited });
    return result;
  }
  // The workflow's writes are put in the boxes when it is first opened, before any answer: a box it fills from no
  // answer is filled then.
  let opened = false;

  const panel = Object.assign(document.createElement("aside"), { className: "questions", hidden: true });
  let at = 0;
  const el = (tag, props = {}) => Object.assign(document.createElement(tag), props);
  // What the page says about an answer (§8.4, §8.7): that it could not be read, and the message of every check it
  // fails. The answer stays, and the person goes on: a check does not stop them.
  const notesOf = (s) => [...(s?.unreadable ? [text("This could not be read: {why}.", { why: s.unreadable })] : []), ...(s?.failed.length ? s.failed.map((message, index) => presentation.check?.(s, message, index) ?? message) : [])];
  const noted = (s) => notesOf(s).map((m) => el("p", { className: "check", role: "alert", textContent: m }));

  function render() {
    const result = worker ? latest : run(p, answers, { today, limit: PAGE_LIMIT });
    panel.replaceChildren();
    const close = el("button", { type: "button", className: "close", textContent: "×" });
    close.setAttribute("aria-label", text("Close"));
    close.onclick = () => toggle(false);
    // The question scrolls in its own area; Back and Next sit under it, never over it.
    const body = el("div", { className: "body" });
    const nav = el("div", { className: "nav" });
    panel.append(close, body, nav);
    if (!result || (pending && at >= result.steps.length)) {
      body.append(el("p", { className: "check", textContent: text("Calculating answers…") }));
      const back = el("button", { type: "button", className: "quiet", textContent: text("Back"), disabled: at === 0 });
      back.onclick = () => (at--, render());
      nav.append(back);
      return;
    }
    const { steps, fault, links } = result;
    at = Math.max(0, Math.min(at, steps.length));
    // A run that stops at a fault still asks every question it reached before the fault: an answer to one of them
    // may be what avoids it. The fault is the end, after the last question reached, and Back goes to any of them.
    if ((fault || result.error) && at === steps.length) {
      if (!onRun) console.error(fault ? faultWords(fault) : result.error);
      body.append(el("h2", { textContent: text("These questions stopped working.") }), el("p", { className: "check", role: "alert", textContent: text("Your answers so far are kept. You can fill the form's boxes yourself.") }));
      const back = el("button", { type: "button", className: "quiet", textContent: text("Back"), disabled: at === 0 });
      back.onclick = () => (at--, render());
      nav.append(back);
      onRender?.({ panel, result, at, step: null });
      return;
    }
    if (at === steps.length) {
      body.append(el("h2", { textContent: text("That is every question.") }), el("p", { textContent: text("Your answers are in the form.") }));
      // Answers still not read, or failing a check, are listed with what is said about them, each a way back to it.
      const doubtful = steps.map((s, i) => [s, i]).filter(([s]) => notesOf(s).length);
      if (doubtful.length) {
        body.append(el("p", { className: "check", role: "alert", textContent: text("These answers need a look:") }));
        for (const [s, i] of doubtful) {
          const go = el("button", { type: "button", className: "quiet", textContent: word(s.key, "prompt", s.printed) });
          go.onclick = () => ((at = i), render());
          body.append(go, ...noted(s));
        }
      }
      const back = el("button", { type: "button", className: "quiet", textContent: text("Back") });
      back.onclick = () => ((at = steps.length - 1), render());
      nav.append(back);
      onRender?.({ panel, result, at, step: null });
      return;
    }
    const step = steps[at];
    const q = step.question;
    // Follow this run's destinations first. Static links can contain only a later copy of an answer when a
    // helper names its original field dynamically. Keep them as a fallback when this run has no destination.
    const reached = (links ?? []).filter((l) => l.key === step.key);
    const into = reached.length ? reached : p.linksOf.get(step.key) ?? [];
    if (into.length) show(p.boxes[(into.find((l) => l.direct) ?? into[0]).box].name);
    else unshow?.();
    body.append(el("p", { className: "where", textContent: text("Question {n} of {total}", { n: at + 1, total: steps.length }) }), el("h2", { textContent: word(step.key, "prompt", step.printed) }));
    const help = word(step.key, "help");
    if (help) body.append(el("p", { className: "help", textContent: help }));
    // What is said about this answer, kept current as it changes: shown, and taken away, without leaving the input.
    const notes = el("div", { className: "notes" });
    notes.append(...noted(step));
    const set = (v) => {
      answers[step.key] = v;
      const update = result => {
        if (result && notes.isConnected) notes.replaceChildren(...noted(result.steps.find(s => s.key === step.key)));
      };
      const result = write({ edited: true });
      if (worker) result.then(update); else update(result);
    };
    // Shown: the answer, else the default the program offers for it.
    const value = step.key in answers ? answers[step.key] : step.default;
    const choose = (options, many) => {
      const wrap = el("div", { className: "options" });
      wrap.dataset.question = step.key;
      const current = many ? (Array.isArray(value) ? value : []) : value;
      for (const [v, label] of options) {
        const input = el("input", { type: many ? "checkbox" : "radio", name: step.key, value: v });
        input.checked = many ? current.includes(v) : current === v || (current === true && v === "yes") || (current === false && v === "no");
        input.onchange = () => set(many ? [...wrap.querySelectorAll("input:checked")].map((i) => i.value) : v);
        const l = document.createElement("label");
        l.append(input, " ", label);
        wrap.append(l);
      }
      return wrap;
    };
    if (q.type === "bool") body.append(choose([["yes", text("Yes")], ["no", text("No")]], false));
    else if (q.type === "one_of" || q.type === "any_of") body.append(choose(q.options.map((o) => [o.value, word(`${step.key}.${o.value}`, "label", o.printed)]), q.type === "any_of"));
    else {
      const input = el(q.type === "long_text" ? "textarea" : "input");
      if (input.tagName === "INPUT") input.type = { date: "date", phone: "tel", email: "email" }[q.type] ?? "text";
      if (q.type === "number") input.inputMode = "decimal";
      if (q.type === "long_text") input.rows = 3;
      input.value = value == null ? "" : stringOf(value);
      input.dataset.question = step.key;
      input.setAttribute("aria-label", word(step.key, "prompt", step.printed));
      input.oninput = () => set(input.value);
      body.append(input);
      setTimeout(() => input.focus(), 0);
    }
    body.append(notes);
    const back = el("button", { type: "button", className: "quiet", textContent: text("Back"), disabled: at === 0 });
    back.onclick = () => (at--, render());
    const next = el("button", { type: "button", className: "next", textContent: text("Next") });
    // Next leaves a question not typed in unanswered: its default stands for it (§8.4.1), as an empty line at the
    // terminal's prompt leaves it, so the page and the terminal give the same boxes for the same answers.
    next.onclick = () => (at++, render());
    nav.append(back, next);
    busy();
    panel.onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing && e.target.tagName !== "TEXTAREA") { e.preventDefault(); next.click(); }
    };
    onRender?.({ panel, result, at, step });
  }

  const toggle = (open = panel.hidden) => {
    panel.hidden = !open;
    document.body.classList.toggle("asking", open);
    onToggle?.(open);
    if (open && !opened) (opened = true), write();
    if (open) render();
  };
  return { panel, toggle, write, dispose() { generation++; job?.cancel(); } };
}
