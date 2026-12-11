# Assistant knowledge

Put `.md` or `.txt` files in this folder (for example company information, course material, FAQs, product details). When the VR assistant starts a session, their text is added to its instructions as source data and the robot uses it when answering. Restart the server after adding or editing files.

- This README is ignored.
- Total size is capped (about 40,000 characters). The server prints how much was loaded when it starts.
- Gemini Live models cannot be fine-tuned, so "training" means this folder (knowledge) plus `../persona.md` (personality and rules).
- If the knowledge outgrows one session, the next step is a search step that picks only the relevant parts per question.
