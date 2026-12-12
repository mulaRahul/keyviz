export default {
  locales: [
    "en-US",
    "zh-CN",
    "fr-FR",
    "es-ES",
    "pt-BR"
  ],
  extract: {
    input: "src/**/*.{js,jsx,mjs,ts,tsx}",
    output: "src/locales/{{language}}/{{namespace}}.json"
  }
}