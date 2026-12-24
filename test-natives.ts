// omp provides @oh-my-pi/pi-natives to extensions; `bun test` runs outside omp.
import { mock } from "bun:test";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";

const ordinary = { disallowedSpecial: new Set<string>() };
mock.module("@oh-my-pi/pi-natives", () => ({
	Encoding: { O200kBase: "O200kBase" },
	countTokens: (text: string) => countTokens(text, ordinary),
}));
