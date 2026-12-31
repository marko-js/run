export const reads = [
  ...Object.keys(import.meta.glob("./items/*.ts")),
  import.meta.env.VITE_NEW,
].join();

// Nothing for the entry and route to share when this runs before its setup.
export default process.env.ENTRY_SETUP && Math.random().toString(36).slice(2);
