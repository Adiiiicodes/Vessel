# question and websearch (tools/question.ts, tools/websearch.ts)

- question: hidden from every agent by the sealed config (denied). Asks the user one or more multiple-choice questions and returns the chosen labels. Args `questions[{question, header (<=30 chars), options[{label, description}], multiple?}]`.
- websearch: registered only when Exa is configured. Args `query`, `numResults` (default 8), `livecrawl` fallback|preferred, `type` auto|fast|deep, `contextMaxCharacters` (default 10000). The description carries the current year through the `{{year}}` placeholder so queries about recent material can name it.
