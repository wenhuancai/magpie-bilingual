export function translationInput(messages) {
  const [system, user] = messages;
  if (system.content.includes("<review>")) return JSON.parse(user.content);
  const terms = system.content.match(/^Terms: .*$/m)?.[0];
  const context = user.content.match(/^Context: (.*)\nText:\n/);
  const input = { source: user.content.slice(context?.[0].length ?? 0) };
  if (terms) input.terms = terms;
  if (context) Object.assign(input, JSON.parse(context[1]));
  return input;
}

export function sections(final, draft = final, review = "- 无修正") {
  return ["<translation>", draft, "</translation>", "", "<review>", review, "</review>", "",
    "<final>", final, "</final>"].join("\n");
}

export function translationResponse(content) {
  return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
}

export function reviewResponse(final, draft, review) {
  return translationResponse(sections(final, draft, review));
}
