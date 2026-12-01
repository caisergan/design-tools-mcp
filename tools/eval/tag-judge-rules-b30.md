# Grading rules: element tags

The input file lists items of a catalog of UI/design resources (components, gallery examples, docs pages). Each numbered
line (`<ref>  <item> → tagged: <element>`) shows one item — its name, the site it is on, the description its page gives,
its url — and one UI element the catalog tagged it with. An item with two tags has two lines. The order is random.

Grade whether the tag is right, as a developer who filters the catalog by that element would see it:
- 1 — right: the item is that UI element, a variant of it, or an example/page whose main subject is that element (a
  "pricing table" item tagged pricing; a gallery example of a navigation bar tagged navbar; a card component tagged card).
- 0 — wrong: the element is only mentioned, is a minor part, or the word means something else here (a business card
  mockup tagged card, a font "for banner designs" tagged banner, a company that helps "teams" tagged team).

Judge each line on its own. Use only the text in the input file.

Write the output as a JSON array covering every ref in the input, in file order: [{"ref":"1","grade":1,"reason":"<= 12 words"}, ...].
Make sure it is valid JSON (write it with a short script if that is easier).
