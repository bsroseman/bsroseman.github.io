# Trading game

A classroom market in the browser. A stock is worth one of six values, a few traders are told which, market makers quote, and everyone trades against a clock. Students join from a laptop or phone; the instructor runs each heat from a host screen.

- Front end: this folder, served by GitHub Pages at `/trading-game/`. Plain HTML, CSS and JavaScript modules, no build step.
- Back end: Firebase Realtime Database on the free Spark plan, with anonymous sign-in. Nobody needs an account.

## One-time setup (about 15 minutes)

1. **Create a Firebase project.** Go to <https://console.firebase.google.com>, click *Add project*, give it a name, and turn Google Analytics off. The free Spark plan is enough.
2. **Enable anonymous sign-in.** In the left menu choose *Build → Authentication → Get started → Sign-in method*, pick *Anonymous*, switch it on, and save.
3. **Create the database.** Choose *Build → Realtime Database → Create database*. Pick the location closest to you and choose **locked mode**.
4. **Publish the rules.** In the database page open the *Rules* tab, replace everything with the contents of [`database.rules.json`](database.rules.json), and click *Publish*. These rules make the host the only account that can write game state, and keep each student's role card readable only by that student.
5. **Register a web app and copy the config.** Click the gear next to *Project Overview → Project settings*. Under *Your apps* click the `</>` icon, give the app a nickname, skip Firebase Hosting, and register. Copy the `firebaseConfig` object shown and paste it into [`firebase-config.js`](firebase-config.js), replacing the placeholder values. This object is a public identifier, not a secret, so it is fine to commit. Never commit a service account key.
6. **Commit and push.** GitHub Pages redeploys in a minute or two. Open `https://<your-user>.github.io/trading-game/`. If you still see the yellow "Setup needed" box, the config was not pasted correctly.

If the site is served from a custom domain, add it under *Authentication → Settings → Authorized domains*. `github.io` subdomains and `localhost` work without changes.

## Running a class

**Before class**, on the computer you will run the game from:

1. Open the page and click **Get a room code**. The page remembers that you are the host of that room in this browser, so a refresh brings you straight back.
2. Optionally click **Open board** for a second tab with quotes, time & sales, news and the chart, and project that one. The board shows no individual P&L.

**Students** open the same link, type their first name and the room code, and appear in your lobby. A grey dot next to a name means that device is offline.

**Start a heat.** Check the settings and click **Start heat**. The app draws the value, deals the roles, and shows each student a private role card. With bots making the market every student trades; with *Who makes the market* set to *Students*, tick who should quote or leave it to the app, which favours students who have not made markets yet.

**During the heat** the host screen shows the clock, the quotes, a news desk, a tally of players, time & sales, the chart and a zero-sum check. Positions, P&L, trader roles and the true value stay hidden until you click **Show roles (private)**, so the host screen is safe to project; every heat starts hidden. You can pause (the remaining time is kept), resume, or end the heat early. The game cannot proceed while your host tab is closed: students see a banner saying so, and it resumes when you reopen the page.

**Reveal.** At the bell click **Reveal**. Everyone sees the true value, who was informed, the chart with the informed traders' trades filled in, results ranked on profit at the true value, a trading-activity table, and the season leaderboard. **Export CSV** downloads the heat's fills.

**Next heat.** Click **New heat**. Students stay in the room, positions reset, and you can change the settings. Players are told the range of informed traders, never the draw.

## The game, as implemented

- **The stock** is worth one of six equally likely values, $100 to $150 in $10 steps (`VALUES` in `cengine.js`). Fair value before trading is $125. Everyone starts with no shares and no cash; short positions are allowed.
- **Roles.** Between the minimum and maximum number of traders (host settings, default 1 to 3) are informed and see the true value on their role card. The rest are uninformed. Everyone sees every trade and who made it.
- **Bots make the market** by default: two of them (up to four) always quote. Each holds a belief over the six values that every share traded updates (a buy at $p is evidence the value is above $p, a sell that it is below, assuming a share of the flow is informed, inferred from the announced range or set by the host), and quotes the bid and ask at which it expects to break even against that mix of traders (`zeroProfitQuote` in `cengine.js`), capped at a maximum spread. Because they are hit continuously, each bot also leans its quote against its own inventory (default $0.20 per share held), widens as inventory grows, and pulls one side entirely at a maximum inventory.
- **Students can make the market instead.** Then the bots sit out, the chosen number of students are dealt the market-maker role and the rest trade. A quote goes live the moment it is posted. Each side is good for a set number of shares (default 6); once a side has been hit for that many it steps a set amount away (default $1) on its own, once, until the quote is re-posted. Ties between students at the same price are settled by a coin flip. Market makers pay no commission and are ranked among market makers at the reveal.
- **Trading.** A heat runs on a visible clock (default 3 minutes). Anyone can buy or sell at the best quote at any moment. A commission per share (default $0.20), a maximum order size (default 3) and a cooldown between one trader's fills (default 1 second; an order that arrives sooner waits while everyone else trades) are enforced by the referee. Prices move in half-dollar ticks by default. A position limit is available but off by default; when set, reducing a position is always allowed.
- **News.** The host can release a free-text headline, or an *analyst note*: a public signal that names the true value with a set accuracy (default 75%) and also moves the bots.
- **P&L** is shown marked to market at the midquote, plus a row of P&L at each of the six possible values. The host's zero-sum check (shares net to zero, cash plus fees nets to zero) does not depend on the value.
- **Scoring.** Students are ranked on profit at the true value, overall and within role. A season leaderboard averages each student's rank across heats and the lowest average wins, as at the Rotman International Trading Competition. Practice heats (a host setting: no informed traders) are not scored.

Host settings and their defaults: heat length 180 s, who makes the market (bots), informed traders 1 to 3, analyst note accuracy 75%, price step $0.50, max shares per order 3, seconds between one trader's fills 1, position limit 0 (none), commission $0.20; student market makers per heat 2, quote good for 6 shares per side, then steps away $1; bots 2, bot max spread $8, assumed informed share 0 (= from the range), bot inventory lean $0.20 a share, bot max inventory 40.

## Practice mode

Anyone can rehearse alone, with no room and no Firebase: `continuous.html?practice=noise` (uninformed trader), `?practice=informed` or `?practice=mm`. You play one two-minute heat against four computer traders; it reveals itself and offers *Play again*. Nothing is saved.

Exactly one trader knows the value: you when you practise as the informed trader, otherwise one of the computers. The informed computer buys while the ask plus the fee is below the value, sells while the bid less the fee is above it, and otherwise waits, so it never trades the wrong way. The other computers trade at random. As a market maker you quote alone, with no bots.

The pacing is tuned so that each role teaches its lesson (`PACE` and `PRACTICE_SETTINGS` in `cpractice.js`). Over a few hundred simulated heats: an uninformed student who copies the one-way trader earns a little, one who clicks at random loses; an informed student always profits; a market maker whose quote never moves loses heavily when the value is far from $125, and one who leans against inventory and widens comes out ahead. The reveal shows the chart with the informed trades filled in, which is the debrief.

The same engine, referee and screens are used, backed by an in-memory store (`localdb.js`) instead of the database.

## How the pieces fit

| File | Role |
|---|---|
| `../trading-game.html` | Overview page at the site root, linked from the nav. Figure 1 there is drawn by `chart.js` from `sample-heat.js`. |
| `continuous.html`, `styles.css` | The game: a single page with every screen (join, trader, market maker, host, board, reveal). `index.html` and `play.html` redirect to it. |
| `cengine.js` | Pure game rules: quotes, the bot model, fills, P&L, dealing roles, results, season, CSV. No Firebase, no DOM. |
| `creferee.js` | The host's loop: validates orders and quotes, records fills, runs the bots and the clock, builds the reveal. Runs only in the host's browser. |
| `capp.js` | Firebase wiring, routing between screens, rendering. |
| `chart.js` | The price chart. |
| `cpractice.js`, `localdb.js` | Solo practice: the computer traders and the in-memory store they run against. |
| `sample-heat.js`, `tools/sample-heat.mjs` | The recorded practice heat that Figure 1 replays, and the script that records it: `node tools/sample-heat.mjs 23`. The script also rewrites the static copy of the figure inside `../trading-game.html`, which is what shows when the page is opened from disk or without scripts. |
| `firebase-config.js` | Your project's public config. |
| `database.rules.json` | Security rules to publish in the console. |
| `tests/` | Unit tests for the engine and end-to-end tests of the referee and practice mode against an in-memory stand-in for the database. |

The code keeps a few names from an earlier turn-based version of the game: `round` is the heat counter, an order's `turnNo` is its heat number, the uninformed role is `noise`, and the file names carry a `c` for "continuous".

### Data layout in the database

Everything for one room lives under `rooms/<CODE>/`:

- `meta`: host uid, phase, heat number, settings. Readable by anyone signed in; writable only by the host.
- `players/<uid>`: name and online flag. Each player writes only their own.
- `public`: market makers, quotes, positions, time & sales, news, the clock, the reveal, the season. Host-only writes.
- `private/<uid>`: the player's role card (and the true value if informed) plus notices from the referee. Readable only by that player and the host.
- `host`: the true value and every role. Host only.
- `requests/orders/<uid>` and `requests/pending/<uid>`: an order, or a market maker's quote. Each player writes their own; the host reads and clears them.

### Trust model

The host's browser is the referee: it draws the value, deals roles, and is the only writer of fills, positions and the tape. Players can only write an order or a quote under their own uid, and the referee checks the heat, the order size, the position limit, the cooldown and the spread limit before acting. Nothing public contains the true value or who is informed until the reveal. Anyone with access to the host's device could read the answer; that is an accepted trade-off for a classroom game.

A student's identity is their browser's anonymous Firebase account. Refreshing the page or coming back after a dropped connection restores their role and position. Clearing site data or switching browsers mid-heat creates a new identity; they would be dealt in at the next heat.

## Tests

From this folder, with Node 20 or newer:

```
node --test tests/
```

Without Node installed, VS Code's bundled runtime works from Git Bash:

```
ELECTRON_RUN_AS_NODE=1 "/c/Users/<you>/AppData/Local/Programs/Microsoft VS Code/Code.exe" --test tests/cengine.test.js tests/creferee.test.js
```

The tests cover the fill and P&L arithmetic, the zero-sum invariant after every write, the bots' beliefs and quotes, the cooldown and position limit, student market makers, a full heat through reveal and a second heat, pause and resume, the host reloading mid-heat, and the computer traders in practice mode.

### Checking the rules in the console

The Realtime Database page has a *Rules Playground*. Useful checks, each simulated as an authenticated user with a made-up uid:

- Read `rooms/ABCD/private/<someone else's uid>` as a player: should be denied.
- Read `rooms/ABCD/host` as a player: denied.
- Write `rooms/ABCD/public/positions/<own uid>` as a player: denied.
- Write `rooms/ABCD/requests/orders/<own uid>` with `{side: "buy", qty: 1, turnNo: 1, ts: 1}` as that player: allowed.

### Multi-tab dry run

Open the page in one normal window as the host and in several private or guest windows as players (each private window gets its own anonymous identity). One host and two players are enough for a short heat.

## Still open

- Whether the CSV layout should match the workbook's Log sheet exactly for the pandas exercise. The export has one row per fill with clock time, seconds into the heat, trader, action, shares, price, market maker, best bid and ask at the time, the fee, and the trader's position and cash afterward.
