/** @type {import('prettier').Config & import('prettier-plugin-tailwindcss').PluginOptions} */
export default {
  plugins: ["prettier-plugin-tailwindcss"],
  // The Windows working tree is CRLF and CI checks out LF: keep each file's own endings.
  endOfLine: "auto",
};
