# Settlement Reconciliation

Upload the settlement file (the Authorize.net download or the team's `AuthorizeNet_<day>_output` workbook). For every order the tool finds the
receipt in QuickBooks Online, compares it with the file, corrects the sales tax, and gives back the output workbook.
There is no WooCommerce connection and no database; nothing is saved on any server.

## Reconciliation rules

- For workbooks, **Line Amount (F)** is the target QuickBooks receipt total. The required tax equals the target less the current QuickBooks pre-tax amount. The app overrides the tax directly and can make item tax codes non-taxable if removing all tax is required. Totals below the pre-tax amount need review.
- **File Amount (J)** and **Order Total Tax Amount (L)** remain visible as source references. Raw settlement files without Line Amount use settlement amount and file tax. A raw refund with a known tax amount can use the approved `QB_REFUND_ADJUSTMENT_ITEM` for a pre-tax difference.
- When QuickBooks exposes a separate shipping tax rate, the app overrides only the other tax and verifies that the saved tax breakdown still includes the expected shipping tax. Receipts without a separable breakdown require review.
- A correction succeeds only when a separate read of the same QuickBooks receipt confirms the exact target total and tax. Verify and download Excel rechecks each row. The export preserves Line Amount as the target and shows the separate live QuickBooks total and target tax.

## Settings (Vercel → Environment Variables)
See `.env.example`. Only these are used: `APP_PASSWORD`, `SESSION_SECRET`, `QB_CLIENT_ID`, `QB_CLIENT_SECRET`, `QB_ENVIRONMENT`, `QB_REDIRECT_URI`, `DOC_PREFIX_SALE`, `DOC_PREFIX_REFUND`, `ALLOW_PRODUCTION_WRITES`, `DEPOSIT_ACCOUNT`, `QB_REFUND_ADJUSTMENT_ITEM`, `TAX_OVERRIDE_API`.
You can delete `WOO_*`, `SUPABASE_*`, `KV_*`, `UPSTASH_*` and `TAX_VIA_API`.

## QuickBooks login
The login is kept in an encrypted cookie in each person's own browser (about 100 days). Each person clicks **Connect to QuickBooks** once in their browser.
If the cookie is cleared, connect again.

## First test on the real company
1. `QB_ENVIRONMENT=production`, production keys, `ALLOW_PRODUCTION_WRITES=no`. Connect, upload the file, run the check. Nothing is changed.
2. Set `ALLOW_PRODUCTION_WRITES=yes`, fix one receipt, open it in QuickBooks and confirm. Then use Fix all.
3. The app tries supported tax payloads on each receipt and verifies the saved total and tax. It attempts to restore the original receipt if every correction fails. Fix All continues with other receipts and records the outcome in the Failed tab. Set `TAX_OVERRIDE_API=no` to disable exact-tax overrides.
4. The workflow opens Fixes needed after the check and advances to Failed, Review needed, or Download as each queue clears.

## Develop
`npm install`, `npm test`, `npm run dev`.
