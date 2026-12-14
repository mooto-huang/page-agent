# ERP Cross-Tab Stress Test Harness (`page-a.html` + `page-b.html`)

Standalone, zero-dependency test pages for real-machine verification of `page-agent-ext`, `tab-guard`, and `cdpGuard` under 50-row cross-tab ERP workflows and 10+ minute background execution.

## 1. Quick Start

Serve the directory over HTTP (do **not** open via `file://`, because Chrome blocks extension content-script injection on `file://` URLs by default):

```bash
python3 -m http.server 8765 --directory erp-stress-test
```

Then open in Chrome:

- **Page A (Source List & Live Reconciliation)**: `http://127.0.0.1:8765/page-a.html`
- **Page B (Target ERP Search & Entry SPA)**: `http://127.0.0.1:8765/page-b.html`

> Optional cross-origin check: start a second server on port `8766` and point Page A's task prompt to `http://127.0.0.1:8766/page-b.html`.

## 2. Simulated Business Workflow

1. **Page A (`page-a.html`)** holds **50 deterministic procurement rows** (selectable scale: `5` / `20` / `50`, paginated 10 rows per page). Each row has:
    - `产品名称` (with shared-prefix product families to verify search disambiguation)
    - `数量`
    - `价格`
    - `收款方ID`
    - `收款方名称`
2. **Page B (`page-b.html`)** exposes 60 products (the 50 order SKUs plus 10 decoy SKUs):
    - **Search view (`#/search`)**: search by `产品名称` or `SKU`, wait for simulated async API latency, and click `信息录入`.
    - **Entry view (`#/entry?sku=...`)**: fill `数量`, `价格`, `收款方ID`, and select/filter `收款方名称` from a focus-sensitive custom dropdown, then click `提交录入` (runs `setTimeout` + `requestAnimationFrame` before persisting to `localStorage` and returning to `#/search`).
3. **Live Reconciliation**: Page A listens to `storage` events and automatically checks all 5 fields per row (`待录入` / `已完成` / `字段不匹配` / `重复录入`).

## 3. Recommended A/B Test Matrix

| Group                                 | Extension Settings                                                                                        | Page B Fault Switches                                                        | Expected Behavior                                                                                                           |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Baseline (Off)                        | `Background Tab Guard`: **Off**                                                                           | `strictFocus=true`, `asyncDelayMs=600`, `rafSubmit=true`                     | Background tab stalls on `rAF` or fails focus-sensitive dropdown/submit when unfocused.                                     |
| Guard Only                            | `Background Tab Guard`: **On**, `Tab Execution Mode`: `background` or `window`, `CDP Keep-Alive`: **Off** | Same as above                                                                | Unblocks `rAF` and protects from discard; strict focus check rejects unfocused submit until auto-wake fallback focuses tab. |
| Guard + CDP                           | `Background Tab Guard`: **On**, `CDP Keep-Alive`: **On**                                                  | Same as above (also test `hardNavigation=true` for full-reload CDP re-apply) | Background tab stays focused (`hasFocus: true`) and unthrottled without stealing OS/tab focus across all 50 rows.           |
| Host Backgrounding (`PAGE_AGENT_EXT`) | Same as Guard + CDP; start batch driver in Page A `<details>` panel and immediately background Page A     | `50` rows, `batchSize=5`                                                     | Tests both host-tab 60s timer throttling (`runtime.Port` keep-alive) and cross-batch CDP reset/re-attach.                   |

## 4. Health Probe & Interpreting Metrics

Both pages mount a non-interactive top-right probe (`window.__erpStressStats()`):

- `focus` / `vis`: live `document.hasFocus()` and `document.visibilityState`.
- `maxTickGapMs`: largest observed delay between `1000ms` ticks. Values near `60000ms` indicate Chrome 5-minute background timer throttling.
- `throttledTicks`: number of ticks where the interval exceeded `2500ms`.
- `blurs`: cumulative window `blur` events plus unfocused ticks (`0` when `cdpKeepAlive` keeps the target tab focused cleanly).
