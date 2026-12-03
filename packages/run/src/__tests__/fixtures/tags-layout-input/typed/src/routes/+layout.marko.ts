// `+layout.marko` as the language tools type it: its `<return>` reads its input.
export interface Input {}
declare const input: Input;
export default { content: input.content satisfies Marko.Body };
