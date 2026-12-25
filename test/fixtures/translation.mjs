export function translationInput(messages) {
  return JSON.parse(messages.at(-1).content);
}

export function sections(final, draft = final, review = "- 无修正") {
  return ["<translation>", draft, "</translation>", "", "<review>", review, "</review>", "",
    "<final>", final, "</final>"].join("\n");
}

export function rawResponse(content) {
  return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
}

export function translationResponse(final, draft, review) {
  return rawResponse(sections(final, draft, review));
}
