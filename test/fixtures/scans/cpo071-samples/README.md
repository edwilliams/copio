# CPO-071 Auto-Enhance Regression Samples

Generated from `test/fixtures/scans/ground-truth.json` (`cpo071Fixtures`) using `applyAutoEnhanceToImageData` in `js/lib/copio-filter-worker.js`.

| Condition | Original | Auto-Enhanced | Paper p85 Luma (Before → After) | Warm Cast `|R-B|` (Before → After) |
|---|---|---|---|---|
| shadowed_receipt | `../receipt_01.jpg` | `receipt_01-auto.jpg` | 155 → 247 | 23.9 → 8.3 |
| yellow_paper | `../a4_doc_03.jpg` | `a4_doc_03-auto.jpg` | 212 → 250 | 15.5 → 7.8 |
| low_light | `../a4_doc_05.jpg` | `a4_doc_05-auto.jpg` | 200 → 251 | 5.2 → 0.9 |
