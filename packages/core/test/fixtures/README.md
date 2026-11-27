# Parsed fixture texts

`*.txt` here are the PDFs in `fixtures/documents/` parsed exactly as the worker does
(`apps/worker/src/extraction/pdf.ts`: unpdf `extractText(doc, { mergePages: true })`), committed so
`@lomi/core` tests run on real parser output without depending on unpdf.

Regenerate (from `apps/worker`, where unpdf is installed) if the parser or the PDFs change:

```sh
node --input-type=module -e '
import { readFile, writeFile } from "node:fs/promises";
import { extractText, getDocumentProxy } from "unpdf";
for (const n of ["invoice-001", "invoice-001.v2", "lease-excerpt-001", "market-report-excerpt-001"]) {
  const pdf = new Uint8Array(await readFile(`../../fixtures/documents/${n}.pdf`));
  const { text } = await extractText(await getDocumentProxy(pdf), { mergePages: true });
  await writeFile(`../../packages/core/test/fixtures/${n}.txt`, text);
}'
```
