# Pill-ganizer medication library

Public FDA and NLM data, trimmed for the [Pill-ganizer](https://github.com/Stimmie/pill-ganizer) app so it can
show medication information and look up barcodes without an internet connection.

- **What's in it:** the FDA's NDC Directory (trimmed) and FDA drug labels for about 470 commonly prescribed
  medications, from [openFDA](https://open.fda.gov/) bulk downloads, plus RxNorm ingredient ids from
  [NLM RxNav](https://lhncbc.nlm.nih.gov/RxNav/). No information about any person is in this repo.
- **How it updates:** a GitHub Actions workflow (`.github/workflows/build-library.yml`) runs every Monday. It
  publishes the files as a GitHub Release and then commits `manifest.json` here, which the app checks.
- **Not medical advice.** This is a copy of public FDA labelling. Always follow your prescriber, your
  pharmacist and the label that came with your medication.

## Running it

Node 22.18 or newer.

```bash
npm test                      # checks the transforms with small made-up examples (no network)
node generate.mjs --out out   # full build: downloads about 1.5 GB from openFDA, takes 10-30 minutes
node check-publish.mjs --dir out --previous manifest.json
```

`label-sections.ts` is a copy of the app's `src/features/drugs/label-sections.ts`; keep the two in step.
The app repo's `tools/library/README.md` has the full description of the file formats.

## Signing (one-time setup)

The app only installs a library whose `manifest.json` is signed with your own key. The workflow signs it in its
`publish` job and fails (publishing nothing) until the key is set up:

1. On your own computer: `node keygen.mjs --out ~/library-signing-key.txt`. It writes the private key to that
   file and prints the **public** key.
2. Here on GitHub: Settings › Secrets and variables › Actions › New repository secret, name
   `LIBRARY_SIGNING_KEY`, value = the contents of the key file.
3. Put the printed public key in the app (`src/features/drugs/library/signature.ts`, `LIBRARY_PUBLIC_KEY`).
4. Run the workflow once by hand (Actions › Build medication library › Run workflow).
5. Keep the key file in a password manager, then delete it. Never commit it (`.gitignore` covers it).
