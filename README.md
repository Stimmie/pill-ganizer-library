# Pill-ganizer medication library

Public FDA and NLM data, trimmed for the [Pill-ganizer](https://github.com/Stimmie/pill-ganizer) app so it can
show medication information and look up barcodes without an internet connection.

- **What's in it:** the FDA's NDC Directory (trimmed) and FDA drug labels for about 470 commonly prescribed
  medications, from [openFDA](https://open.fda.gov/) bulk downloads, plus RxNorm ingredient ids from
  [NLM RxNav](https://lhncbc.nlm.nih.gov/RxNav/). No information about any person is in this repo.
- **How it updates:** a GitHub Actions workflow (`.github/workflows/build-library.yml`) runs every Monday. It
  publishes the files as a GitHub Release and then commits `manifest.json` here, which the app checks.
- **Signed:** `manifest.json.sig` is an Ed25519 signature over `manifest.json` (which lists every file's
  sha256). The app only installs a library whose signature checks out with the public key built into it. The
  private key is the Actions secret `LIBRARY_SIGNING_KEY` (made with `node keygen.mjs`); the workflow fails
  without it, so nothing unsigned is published.
- **Not medical advice.** This is a copy of public FDA labelling. Always follow your prescriber, your
  pharmacist and the label that came with your medication.

## Running it

Node 22.18 or newer.

```bash
npm test                      # checks the transforms with small made-up examples (no network)
node generate.mjs --out out   # full build: downloads about 1.5 GB from openFDA, takes 10-30 minutes
node check-publish.mjs --dir out --previous manifest.json
node keygen.mjs --out ~/library-signing-key.txt   # once: makes the signing key pair (prints only the public key)
```

`label-sections.ts` is a copy of the app's `src/features/drugs/label-sections.ts`; keep the two in step.
The app repo's `tools/library/README.md` has the full description of the file formats and the key setup.
