# Gemini Web App — Try-It Photo Grading Prompt (Google Photos → `a2-tryit-vision/v1`)

Use this guide whenever you snap phone photos of student **Try-Its**, have **Gemini Web App** read them straight from your **Google Photos**, and route the resulting JSON into the Algebra 2 grading pipeline (`scripts/import-tryit-grades.mjs` → Review UI → `roster-local/gradebook/ledger.json` → Schoology).

---

## 1. Quick 3-Step Workflow

1. **Snap & group on your phone:** Photograph each student's Try-It page (with their name visible) and drop the batch into a quick Google Photos album named by period and lesson (for example, `A2 Period C 2-1 Try-Its`).
2. **Run in Gemini Web App:** Open Gemini Web App with the **Google Photos** extension/app connected, copy the **Master Prompt** in Section 3 below, fill in the 6 lines in the header block (plus the Try-It answer key), and send.
3. **Import & review locally:** Copy Gemini's `json` code block into a file (e.g. `roster-local/grading/inbox/2026-12-04-C-2-1.json`) or paste it to your IDE agent (`scripts/import-tryit-grades.mjs`), review only the flagged/low-confidence items in the local Review UI, and push to Schoology.

> **Using `build-tryit-prompt.mjs` (Phase 3+):** Once Phase 3 is built, run `node scripts/build-tryit-prompt.mjs --lesson 2-1 --section C --date 2026-12-04 --album "A2 Period C 2-1 Try-Its"` to auto-fill the prompt with the exact Try-It text and Teacher's Edition answer key from `../Lesson_planning/a2_2-1_fast.tex`.

---

## 2. Photo-Taking Tips for 95%+ Accuracy

- **Keep the Name header + Try-It box in the same shot** whenever possible (a single portrait photo of the top half or full page works best).
- **One section per Google Photos album** (or note an exact 10-minute capture window) so Period C, D, and G packets never mix.
- **Two photos for one student?** Snap them back-to-back; the prompt instructs Gemini to merge them into one entry and flag `"multiple-photos"`.
- **Blank Try-It?** Still snap it (with the student's name visible) so Gemini marks `score: 0, missing: true` instead of leaving you wondering whether a student was skipped.

---

## 3. Copy-Paste Master Prompt (Google Photos → `a2-tryit-vision/v1`)

Copy everything inside the fenced block below, replace the `[BRACKETED]` header fields, and paste directly into Gemini Web App:

````markdown
Use my Google Photos integration to inspect every student-work photo in the album/window specified below, grade each student's Try-It(s) on accuracy AND depth of mathematical work using the 0–10 rubric, and return structured JSON matching schema `a2-tryit-vision/v1`.

=== BATCH HEADER (FILL THIS IN) ===
- Section: [C / D / G]
- Lesson: [e.g. 2-1]
- Quiz / Due Date (YYYY-MM-DD): [e.g. 2026-12-04]
- Try-It(s) to Grade: [e.g. Try It 5  OR  Try It 1, Try It 4]
- Google Photos Album or Date/Time Window: [e.g. Album "A2 Period C 2-1 Try-Its" from Dec 4, 2026]
- Answer Key & Required Work Steps:
  [Paste the expected final answer(s) AND the key intermediate steps students must show for full depth of work.]

=== 0-10 SCORING RUBRIC (ACCURACY + DEPTH OF WORK) ===
- 10: Correct final answer AND clear, complete mathematical work/reasoning shown.
- 9: Correct final answer with complete work, plus a minor notation slip (e.g., missing units or minor interval bracket slip).
- 8: Strong, complete work with one minor arithmetic/sign error, OR correct final answer with thin/abbreviated work.
- 6-7: Correct setup/strategy and meaningful partial work, but incomplete or has a significant conceptual/algebraic error.
- 3-5: Attempted with minimal relevant setup/work; mostly incorrect.
- 1-2: Barely started or only copied the problem prompt.
- 0 (missing: true): Blank Try-It box, "IDK", or no mathematical attempt visible.

=== STRICT RULES ===
1. Transcribe `rawName` VERBATIM as handwritten on the paper. If the name is missing, cropped out, or unreadable, set `"rawName": null` and include `"illegible-name"` in `flags`. NEVER guess a student's name.
2. NEVER invent unseen steps. If handwriting is blurry, glare covers work, or part of the Try-It is cut off, set `"confidence": "low"` and add `"needs-teacher-look"` (and `"cropped-off"` if cut off) to `flags`.
3. If an answer appears correct with almost no supporting steps, cap score at 8 and add `"copied-no-work"` to `flags`.
4. If one photo shows multiple requested Try-Its for a student, output one JSON object per `(student, tryIt)`.
5. If one student's Try-It spans two consecutive photos, combine into one JSON object, list both photo references in `photoRef` (comma-separated), and add `"multiple-photos"` to `flags`.
6. Output ONLY these two sections in your response:
   (A) One fenced ```json block strictly following the `a2-tryit-vision/v1` schema below (valid JSON, no trailing commas or comments).
   (B) A brief Markdown "Teacher Quick-Check Table" listing ONLY entries where `confidence !== "high"` or `flags.length > 0`.

=== REQUIRED JSON SCHEMA (`a2-tryit-vision/v1`) ===
```json
{
  "schemaVersion": "a2-tryit-vision/v1",
  "captureMode": "google-photos",
  "section": "C",
  "lesson": "2-1",
  "quizDate": "2026-12-04",
  "tryIts": [5],
  "entries": [
    {
      "photoRef": "IMG_4021.jpg (or photo timestamp/index)",
      "rawName": "Handwritten Name or null",
      "tryIt": 5,
      "score": 8,
      "missing": false,
      "accuracy": "correct | minor-error | incorrect | blank",
      "workDepth": "full | partial | minimal | none",
      "confidence": "high | medium | low",
      "flags": [],
      "rationale": "1-2 concise sentences citing observed work vs. answer key.",
      "misconception": "short-kebab-tag-or-null",
      "studentFeedback": "Optional short actionable tip for the student, or null"
    }
  ]
}
```
````

---

## 4. Variant Note: Anonymized PDF Crops (`S01_TI5.png`)

When you instead scan all packets into one PDF and export anonymized crops via `tools/split_packet_scan.py --export-gemini-web` (zero student names uploaded):

- Upload the `S01_TI5.png`, `S02_TI5.png`, ... files directly in Gemini Web App (no Google Photos needed).
- Replace the Google Photos line in the prompt with:
  - `captureMode`: `"pdf-crop"`
  - *"Each uploaded image is named `S<NN>_TI<K>.png`. Set `rawName` to the exact anonymous ID (`S01`, `S02`, ...) and `photoRef` to the exact uploaded filename (`S01_TI5.png`). Do not try to infer real student names."*
- `scripts/import-tryit-grades.mjs` automatically maps `S01..SNN` back to real students locally via `roster-local/grading/exports/<lesson>-<section>/anonymize-map.json`.
