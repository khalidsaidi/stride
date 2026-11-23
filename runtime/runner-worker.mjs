// A dedicated, on-device VM. It has no provider, storage or network protocol.
import { load, run } from "./vm.mjs";
import { D } from "./values.mjs";

const answer = value => value[0] === "decimal" ? new D.Decimal(value[1], value[2])
  : value[0] === "json-number" ? new D.JsonNumber(value[1])
    : value[0] === "array" ? value[1].map(answer) : value[1];

self.onmessage = ({ data }) => {
  try {
    const answers = Object.fromEntries(Object.entries(data.answers).map(([key, value]) => [key, answer(value)]));
    self.postMessage({ result: run(load(data.bytes), answers, data.options) });
  } catch (error) {
    self.postMessage({ error: String(error?.message ?? error) });
  }
};
