/// <reference types="@marko/runtime-tags" />

// Marko 6's types, with the call signature the language tools give a body.
declare namespace Marko {
  interface Body<in Params extends readonly any[] = [], out Return = void> {
    (...params: Params): Return;
  }
}
