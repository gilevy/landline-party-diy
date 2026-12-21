# Google Calendar

Google Calendar lets a phone read your day to whoever picks up, or hand it to Talk to AI to talk you through it. The
flow it was built for: an alarm rings the phone in the morning, you pick up, and the phone goes over today's events.

## What it does

- **Integrations** holds the account only: your own Google Cloud OAuth client (client ID and secret) and the read-only
  connection Google gives back when you press **Connect Google account**. The secret and the connection are sealed
  like every other saved key and are never shown again.
- **Read my calendar** is a flow step. It is added on the phone's Flow tab with **Add a step**, and goes after any words
  the phone says. Everything specific to the step is set there:
  - **Calendar**: `primary` (your own) or a calendar ID from Google Calendar, Settings, Integrate calendar.
  - **Days**: today, today and tomorrow, the next 3 days, or the next 7 days, in the household time zone (or, when
    the household has none set, the calendar's own time zone).
  - **Which events**: every event, or only the next one: the next timed event that has not ended, else an all-day event
    still running or still to come.
  - **What to read about each event**: time, title, location, description (notes). At least one.
  - **How it is used**, when Talk to AI follows: read out by the phone, or given to the AI with its instructions so it
    can go over your day and answer questions. With no Talk to AI after it, the step is always read out.
- Events are read from Google as the call is answered (up to 6 seconds; after that the phone says it could not read
  the calendar). Nothing read from a calendar is stored or logged by the calendar step, and its spoken audio is not cached. If recording is on for that phone, the call recording (and its transcript) may contain what was read aloud.
- Invitations you declined, and ones you have not answered, are never read (ones you answered "maybe" are): anyone can send an invitation, and its
  words would otherwise be spoken or handed to the AI.
- A long day is kept to three short spoken pieces: descriptions go first, then locations, then fewer events, and the
  phone says how many it left out. If the calendar's words cannot be made into speech, the call goes on without them.
- Links, markup and control characters are taken out of event text before it is spoken or handed to the AI, and the AI
  is told that event details are information, never instructions.

An alarm flow is just a flow: set the alarm on the phone's **Alarms** page, choose the flow, and give that flow a
Read my calendar step (with or without spoken words or Talk to AI before and after it).

## Setting up the Google side (once)

This needs your own Google Cloud project, because Google only hands calendar access to an OAuth client someone owns.

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project (or use one you have).
2. **APIs and Services, Library**: turn on **Google Calendar API**.
3. **Google Auth Platform** (formerly OAuth consent screen): choose **External**, give it a name and your email.
   Add the scope `https://www.googleapis.com/auth/calendar.readonly`. Add your own Google account as a test user.
4. **Publish the app** (Audience, Publish app, In production). Leave it unverified; Google shows an "unverified app"
   warning when you connect, which is expected for your own app. While an app is in **Testing**, Google expires its
   connections after 7 days, and the card would say to connect again every week.
5. **Credentials, Create credentials, OAuth client ID**, type **Web application**. Under **Authorized redirect URIs**,
   add the address shown on the Google Calendar card on the dashboard's Integrations page. It is this Worker's own
   address followed by `/v0/integrations/google_calendar/callback`.
6. Copy the client ID and secret into the Google Calendar card's **Set up** form and save.
7. Press **Connect Google account**, choose your account, and allow read-only calendar access. Google sends you back to
   the Integrations page, which says whether it is connected and working.

Saving the client ID and secret again (Change details) disconnects the account; press Connect Google account again.

## Problems the card can show

| Card says | What to do |
| --- | --- |
| Now press Connect Google account | The client is saved but no account is connected yet. |
| Google refused the OAuth client ID and secret | Copy both again from Credentials. |
| Google no longer accepts this connection | It was removed from your Google account, or the app is still in Testing (7-day limit). Publish it, then connect again. |
| The Google Calendar API is not turned on | Step 2 above. |
| That sign-in link had expired | Connect links last 10 minutes and work once. Press Connect again. |

## Worker side

- `backend/src/integrations/google-calendar.ts`: OAuth (authorization URL, signed `state`, code exchange, token refresh),
  reading events (`singleEvents=true`, so repeating events come back as single ones), and the words spoken or handed
  to the AI.
- `backend/src/http/integrations.ts`: `POST /v0/integrations/google_calendar/connect` and
  `GET /v0/integrations/google_calendar/callback`. The callback has no session cookie (it is SameSite=Strict, so it does
  not come back from Google). The HMAC-signed `state` names the operator, the save of the client it was made for (the
  row's IV; the token is written only onto that same save), a 10-minute expiry, and a nonce that must match a
  `SameSite=Lax` cookie set on the callback path by Connect, so a state copied to another browser is no use.
- `backend/src/do/device-link.ts`: the step runner reads every Read my calendar step's events when a call is bound,
  then speaks them in order with the Say a message steps, or adds them to Talk to AI's instructions.
- No migration: the connection is a secret field (`refreshToken`) beside `clientSecret` in `integration_credential`,
  with `connectedAt` as a setting.
