import { D, StrideDate, set } from "./values.mjs";

// JSON-number tokens and exact VM numbers are accepted answers too. Give every
// value a transport envelope so ordinary objects cannot masquerade as a number.
function answer(value, member = false) {
  if (value instanceof D.Decimal) return ["decimal", value.c, value.e];
  if (value instanceof D.JsonNumber) return ["json-number", value.token];
  if (Array.isArray(value) && !member) return ["array", value.map(item => answer(item, true))];
  if (value !== null && ["object", "function", "symbol"].includes(typeof value)) return ["raw", {}];
  return ["raw", value];
}

// Structured cloning keeps exact coefficients and days, but not prototypes.
// Restore only the public question values the workflow runner presents.
function restore(result) {
  const value = (item, question) => {
    if (item == null) return item;
    if (question.type === "number") return new D.Decimal(item.c, item.e);
    if (question.type === "date") return new StrideDate(item.y, item.m, item.d);
    if (question.type === "any_of") return set(item, question.options.map(option => option.value));
    return item;
  };
  for (const step of result.steps) {
    step.value = value(step.value, step.question);
    step.default = value(step.default, step.question);
  }
  return result;
}

export function threadedRun(bytes, answers, options) {
  let thread, finish, settled = false;
  const promise = new Promise((resolve, reject) => {
    finish = (value, error) => {
      if (settled) return;
      settled = true;
      thread?.terminate();
      error ? reject(error) : resolve(value);
    };
    try {
      if (!bytes) throw Error("Worker execution needs a program loaded by workflow(bytes)");
      thread = new Worker(new URL("./runner-worker.mjs", import.meta.url), { type: "module" });
      thread.onmessage = ({ data }) => {
        try { data.error ? finish(null, Error(data.error)) : finish(restore(data.result)); }
        catch (error) { finish(null, error); }
      };
      thread.onerror = (event) => { event.preventDefault(); finish(null, Error(event.message || "The workflow worker could not run")); };
      thread.postMessage({ bytes, answers: Object.fromEntries(Object.entries(answers).map(([key, value]) => [key, answer(value)])), options });
    } catch (error) { finish(null, error); }
  });
  return { promise, cancel: () => finish(null) };
}
