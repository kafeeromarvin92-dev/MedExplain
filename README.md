# MedExplain

Understand medicine labels with Gemini, then review clear instructions in English, Luganda, Kiswahili, or Runyankole.

MedExplain reads medicine-label or prescription photos, separates text found on the label from general AI-generated medicine information, and lets people review the results before viewing them in their selected language. It can create Google Calendar reminder links only from dose times and a duration the user confirms.

## Requirements

- Node.js 18 or newer
- A Google Gemini API key
- A Sunbird AI API token with access to the translation task

## Run locally

1. Copy `.env.example` to `.env`.
2. Set `GEMINI_API_KEY` and `SUNBIRD_API_TOKEN` in `.env`. Never commit `.env`.
3. Start the server:

   ```powershell
   node .\medexplain-server.js
   ```

4. Open <http://localhost:8000>.

The server uses `gemini-3.5-flash` by default. Set `GEMINI_MODEL` in `.env` to use another supported Gemini model.

## Privacy and safety

The selected photo is sent to Google Gemini for analysis. Extracted English text is sent to Sunbird AI for translation. The local server processes images in memory and does not write them to disk. Review all extracted medicine names and instructions against the original package or with a pharmacist.

Common-use information and possible safety notes are AI-generated general information, not personalized advice or a complete safety list. MedExplain does not diagnose, prescribe, or determine a dose or schedule.
