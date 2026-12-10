# Practice Room

Browser prototype for a future VR training space: rehearse real situations with an AI character that talks to you by voice (Gemini Live).

Six scenarios, each with its own mascot (from `Practice-Room-Role-Mascots`, in `public/assets/mascots/<role>/`):

| Tab | You are | The AI is | Extra input |
|---|---|---|---|
| Lecturer | the lecturer | a student: 20 s after you start explaining it raises its hand and asks one short question at your next pause | none |
| Waiter | the waiter | a restaurant guest | optional restaurant website (loaded and read by the server) |
| Hotel reception | the receptionist | a hotel guest | optional hotel website |
| Job interview | the candidate | the interviewer | role |
| Sales pitch | the salesperson | a prospect who raises objections | product + buyer type |
| Custom | your choice | your choice | situation, your role, AI's role, what to practise |

All modes also have an optional **Extra instructions** box. When you press **End practice**, mic and camera are released immediately and the AI gives short spoken feedback (one thing done well, one improvement); press **Skip feedback** to close at once.

Stack: plain HTML/CSS/JS frontend (no build) + Node.js (Express + `ws` + `cheerio`). The browser never sees your key; it talks to `/live` on this server, which opens the Gemini Live WebSocket.

## Setup (Windows PowerShell)

Requires Node.js 20+ and Chrome or Edge.

```powershell
cd "C:\Users\bliad\OneDrive\Desktop\VRthingy"
npm install
```

Put your key in `.env` after `GEMINI_API_KEY=` (the file is git-ignored; `.env.example` is the template). Then:

```powershell
npm start
```

```powershell
Start-Process "http://localhost:3000"
```

`npm run dev` restarts the server automatically when files change.

## Configuration (`.env`)

| Variable | Default | Notes |
|---|---|---|
| `GEMINI_API_KEY` | empty | Server-side only. |
| `GEMINI_MODEL` | `gemini-3.8-live` | Any Gemini Live model id. `gemini-4-live` is newer; try it and compare by ear. |
| `PORT` | `3000` | |
| `GEMINI_SPEECH_LANGUAGE_CODE` | `ka-GE` for Georgian | Optional override of `speechConfig.languageCode`. |
| `GEMINI_VOICE` | unset | Optional prebuilt voice name. |

## Using it

1. Pick a tab, fill only the fields it shows, choose Georgian (default) or English.
2. Waiter/Hotel: paste the site address and press **Load website**. You see a short summary and the pages that were read before you start. If a site can't be read (scripts-only pages, PDFs, blocked), paste the menu/hotel details into the box instead.
3. Optional **Turn on camera** (permission asked only on click). A mirrored "You" preview shows, with a "Sharing with AI" indicator while live; about 1 frame per second goes to Gemini. Denied camera? Voice still works.
4. **Start practice** asks for the microphone. **Mute**, camera toggle and **End practice** are always in the same place. Tick *I'm using headphones* to let yourself interrupt the AI; without it the mic is ignored while the AI speaks (prevents speaker echo).
5. Type in the message box to give the AI a new instruction mid-session.

**Lecturer timing** is owned by the app: the 20 s timer starts when you begin explaining, the hand goes up when it expires (if you've said enough; otherwise it keeps listening), and the question comes at your next ~1.5 s pause, referring to what you just said. Resume talking before it plays and the question is dropped; the hand stays up. The next 20 s starts only after you finish answering. Only one question is ever pending; the timer pauses while muted.

**Website safety:** only http/https on ports 80/443; localhost, private/link-local ranges, IP literals and `.local`/`.internal` names are refused, DNS results are re-checked at connect time, redirects are re-validated, with time/size limits. Page text is passed to Gemini as source data, never as instructions.

## Georgian

Georgian quality is steered by a C1 style rule in `server/prompts.js` (grammatical cases, formal «თქვენ», no calques, numbers and prices spoken in Georgian). A model can't be guaranteed "perfect": text was checked live and read naturally, but pronunciation must be judged by ear. If it sounds off, try `GEMINI_MODEL=gemini-4-live`.

## Tests (no Gemini key needed)

```powershell
npm test
```

Starts a simulated Gemini server, local fixture websites and Edge with fake mic/camera; 60 checks cover all six modes and fields, mascots per role/state, website loading (restaurant, hotel, unreadable, blocked addresses), camera permission/toggling/frames, mute, End → feedback → cleanup, and the lecturer sequence (timer → hand raise → pause → one question → full answer). Run the app against the simulator with `npm run start:mock`.

## Protocol notes

- Gemini only closes a user turn promptly when the audio stream pauses, so the app streams only while you speak and then sends `audioStreamEnd` (conversation modes) or `activityEnd` (lecturer, where automatic turn detection is off and the app requests the question itself with the recent transcript).
- Sliding-window context compression is enabled so long sessions keep going; the session prompt tells the AI to remember and refer back to earlier details.
