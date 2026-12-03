# Trading game

A live, browser-based version of the classroom "trading pit" game. Students join from a laptop or phone, market makers quote, traders trade one at a time, and everyone sees their position and P&L update on every trade. The instructor runs the round from a host screen.

- Front end: this folder, served by GitHub Pages at `/trading-game/`. Plain HTML, CSS and JavaScript modules, no build step.
- Back end: Firebase Realtime Database on the free Spark plan, with anonymous sign-in. Nobody needs an account.

## One-time setup (about 15 minutes)

1. **Create a Firebase project.** Go to <https://console.firebase.google.com>, click *Add project*, give it a name, and turn Google Analytics off. The free Spark plan is enough.
2. **Enable anonymous sign-in.** In the left menu choose *Build → Authentication → Get started → Sign-in method*, pick *Anonymous*, switch it on, and save.
3. **Create the database.** Choose *Build → Realtime Database → Create database*. Pick the location closest to you and choose **locked mode**.
4. **Publish the rules.** In the database page open the *Rules* tab, replace everything with the contents of [`database.rules.json`](database.rules.json), and click *Publish*. These rules make the host the only account that can write game state, and keep each student's role card readable only by that student.
5. **Register a web app and copy the config.** Click the gear next to *Project Overview → Project settings*. Under *Your apps* click the `</>` icon, give the app a nickname, skip Firebase Hosting, and register. Copy the `firebaseConfig` object shown and paste it into [`firebase-config.js`](firebase-config.js), replacing the placeholder values. This object is a public identifier, not a secret, so it is fine to commit. Never commit a service account key.
6. **Commit and push.** GitHub Pages redeploys in a minute or two. Open `https://<your-user>.github.io/trading-game/play.html`. The landing page with the rules is `trading-game.html` at the site root, linked from the nav; `play.html` is the game itself. If you still see the yellow "Setup needed" box, the config was not pasted correctly.

If the site is served from a custom domain, add it under *Authentication → Settings → Authorized domains*. `github.io` subdomains and `localhost` work without changes.

## Running a class

**Before class**, on the computer you will project from or run the game from:

1. Open the page and click **Start a game**. You get a four-letter room code. The page remembers that you are the host of that room in this browser, so a refresh brings you straight back.
2. Optionally click **Open board** to get a second tab with quotes, the tape and the price chart, and project that one. The board shows no individual P&L.

**Students** open the same link, type their first name and the room code, and appear in your lobby. If a student's device shows them offline, the grey dot next to their name tells you.

**Start a game.** Check the settings (defaults are 6 rounds, 2 pass cards, up to 3 shares per order, a $6 maximum spread, a 1-second quote window, 2 market makers, and between 1 and 3 informed traders, the exact number drawn at random each game). Tick a player's box to make them a market maker, or leave it to the app, which favours students who have not made markets yet. **Add a computer market maker** puts a dealer named Computer MM in one of the market-maker seats: it starts at 50/50 on the value, updates that belief after every trade on the tape (assuming the midpoint of the informed range is informed) and always quotes the break-even bid and ask, so it is the zero-expected-profit benchmark the students are competing with; it sees nothing the students cannot. The host tally shows its current belief. Click **Start game**. The app flips the coin, deals roles, and shows each student a private role card.

**During the round** the host screen shows whose turn it is, both quotes, a tally of every player (positions, P&L, trader roles and the true value stay hidden until you click **Show roles (private)**, so the host screen is safe to project; it flips back to the hidden view every game), the tape, the chart and a zero-sum check. Buttons let you pause, skip a trader who has wandered off, or end the round early. The game cannot proceed while your host tab is closed; students see a banner saying so, and it resumes when you reopen the page.

**Reveal.** When the rounds are done, click **Reveal**. Everyone sees the true value, who was informed, P&L at the true value, and their rank within their role. Click **Export CSV** to download the trade log.

**Next game.** Click **New game**. Students stay in the room, positions and pass cards reset, and you can change the settings. The suggested session is: a practice round (tick *Practice round*), then a game with the default range of informed traders, then one with a wider or narrower range. Players are told the range, never the draw.

## Continuous mode (second game)

`continuous.html` is a second game built to feel like an electronic trading competition such as the Rotman International Trading Competition. It reuses the same Firebase project, database rules, styles and chart, but runs in its own rooms (a room code belongs to one mode or the other; joining with the wrong page tells you so). The landing pages of both games link to each other.

What is different from the turn-based game:

- **The stock.** Worth one of six equally likely values, $100 to $150 in $10 steps (`VALUES` in `cengine.js`; the turn-based game keeps its own two values in `engine.js`). Fair value before trading is $125, and because order flow only says "higher" or "lower" rather than naming the answer, the price keeps moving through the heat instead of pinning once the informed traders have shown their hand.
- **No turns.** The host starts a *heat* with a visible countdown (default 3 minutes). Anyone can buy or sell at any moment, as often as they like. Each student's screen keeps a small local queue, so rapid clicks are sent one after another as the host fills them.
- **Bots make the market.** Two bot market makers (up to four) always quote. They are the six-value version of the Computer MM in the turn-based game: a belief over the six values that every share traded updates (a buy at $p is evidence the value is above $p, a sell that it is below, assuming a share of traders are informed, inferred from the announced range or set by the host), and a bid and ask at which they expect to break even against that mix of traders (`zeroProfitQuote` in `cengine.js`), capped at a maximum spread. On top of that, because they are hit continuously, each bot leans its quote against its own inventory (default $0.20 per share held), widens as inventory grows, and pulls one side entirely at a maximum inventory. Analyst hints update the bots' belief as a signal with the announced accuracy.
- **Roles.** With bots making the market every human is a trader; between the minimum and maximum number (host settings) are informed and see the true value on their role card.
- **Student market makers (optional).** The host can switch *Who makes the market* to *Students*. Then the bots sit out, the chosen number of students (ticked in the lobby, or drawn at random favouring those who have not made markets) are dealt the market-maker role and the rest trade. A student's quote goes live the moment it is posted, with the same bid/ask inputs and nudge buttons as the turn-based game and the same maximum spread. Each side of a quote is good for a set number of shares (default 6); once a side has been hit for that many it steps a set amount away (default $1) on its own, once, until the quote is re-posted, which resets the counters. Ties between students at the same price are settled by a coin flip. Market makers pay no commission and are ranked among market makers at the reveal.
- **Costs and limits.** A commission per share (default $0.20), a maximum order size (default 3) and a cooldown between one trader's fills (default 1 second; an order that arrives sooner waits in that trader's slot while everyone else trades) are enforced by the referee. Prices move in half-dollar ticks by default (the price step is a setting). A position limit is available but off by default (0 = none); when set it is shown on the student's screen with a limits bar and reducing a position is always allowed.
- **News desk.** During a heat the host can release a free-text headline, or an *analyst hint*: a public signal that names the true value with a set accuracy (default 75%) and also moves the bots' prices toward it. Students get a toast and a News panel.
- **P&L.** Shown marked to market at the midquote, the way RIT shows it, plus a row of P&L at each of the six possible values. The host's zero-sum check (shares sum to zero, cash plus fees sums to zero) does not depend on the value.
- **Scoring.** At the bell the host clicks *Reveal*. Students are ranked overall within the heat (and within role for information), a *trading activity* table shows each student's orders, shares traded, shares bought and sold, round-trip shares, largest position, average buy and sell prices and fees, and a *season leaderboard* averages each student's rank across heats and orders by lowest average, which is how the RITC scoring methodology works. Practice heats are not scored.
- **Host controls.** Show roles (private) / Hide roles (the tally's positions, P&L, trader roles, the bots' beliefs, the true value and the chart's informed markers stay hidden until you ask, so the host screen is safe to project; every heat starts hidden), Pause (the remaining time is kept), Resume, End heat, Reveal, New heat, Export CSV (one row per fill with seconds into the heat), Open board.

Practice alone with `continuous.html?practice=noise` or `?practice=informed` (bots make the market, four dummy traders hit it at random) or `?practice=mm` (you quote alone for the four dummies, one of whom is informed): one two-minute heat, auto-reveal, nothing saved.

Files: `cengine.js` (rules, bot model, limits, results, season, CSV), `creferee.js` (host loop: fills, bots, clock, news), `capp.js` (browser wiring), `cpractice.js` (dummy traders), `continuous.html`. The chart was moved to `chart.js`, shared by both games. Tests: `tests/cengine.test.js` and `tests/creferee.test.js`.

Settings the host can change before each heat (defaults): who makes the market (bots), student market makers per heat 2, student quote good for 6 shares per side, then steps away $1, heat length 180 s, max shares per order 3, seconds between one trader's fills 1, position limit 0 (none), commission $0.20, price step $0.50, bots 2, bot max spread $8, assumed informed share 0 (= from the range), bot inventory lean $0.20/share, bot max inventory 40, analyst hint accuracy 75%, informed traders 1 to 3, practice heat off.

Student orders are written to the same `requests/orders/<uid>` slot the turn-based game uses, with `turnNo` carrying the heat number, so no change to the published database rules is needed.

## Practice mode

Anyone can rehearse the screens alone, with no room and no Firebase, by opening `play.html?practice=noise`, `?practice=informed`, or `?practice=mm` (the landing page links to all three). The other seats are filled by dummy players named Computer1 to Computer9, so there are always 2 market makers and 8 traders: market makers post a plain opening quote and, after each trade, step it one tick with the trade 40% of the time, against it 10% and otherwise hold; traders pick a side with a lean: informed dummies trade towards the true value and noise dummies follow the direction of the last three fills, each 80% of the time, otherwise 50-50. It runs five rounds, reveals automatically, and offers Restart. Nothing is saved. The same engine, referee and screens are used, backed by an in-memory store (`localdb.js`) instead of the database.

## Rules of the game (as implemented)

- The stock is worth $100 or $130, 50/50. Everyone starts with zero shares and zero cash. Short positions are allowed. The game is zero-sum.
- Market makers must have both a bid and an ask posted, no further apart than the maximum spread. Both must post an opening quote before the first turn starts. They get no pass cards.
- Traders go in a fixed random order for the set number of rounds. On a turn a trader buys or sells 1 to the maximum number of shares at the best quote, or plays a pass card. With no pass cards left they must trade. If both market makers show the same best price, the trader picks one.
- Live quotes freeze during a trader's turn. After the fill there is a quote window with a visible countdown. Market makers can change their pending quote at any time, including during a turn; it only ever goes live when the window closes. The market maker screen shows live and pending quotes side by side.
- P&L is shown in two columns, "if $100" and "if $130", because most players do not know the answer. At the reveal, P&L is computed at the true value and players are ranked within role.

## How the pieces fit

| File | Role |
|---|---|
| `../trading-game.html` | Landing page at the site root, linked from the nav: overview of roles and rules, with a button into the game. |
| `play.html`, `styles.css` | The game: a single page with every screen (lobby, trader, market maker, host, board, reveal). |
| `engine.js` | Pure game rules: quote validation, best-price routing, fills, P&L, dealing roles, ranking, CSV. No Firebase, no DOM. |
| `referee.js` | The host's game loop. Validates every order and pending quote, records fills, runs the quote window, advances turns, builds the reveal. Runs only in the host's browser. |
| `app.js` | Firebase wiring, routing between screens, rendering. |
| `practice.js`, `localdb.js` | Solo practice mode: dummy players and the in-memory store they run against. |
| `botmm.js` | The optional computer market maker: joins a real room as a player and quotes like the risk-neutral (Bayesian) dealer, driven from the host tab. |
| `firebase-config.js` | Your project's public config. |
| `database.rules.json` | Security rules to publish in the console. |
| `chart.js` | The price chart, shared by both games. |
| `continuous.html`, `capp.js`, `cengine.js`, `creferee.js`, `cpractice.js` | Continuous mode, the second game (see above). |
| `tests/` | Unit tests for both engines and end-to-end tests of both referees against an in-memory stand-in for the database. |

### Data layout in the database

Everything for one game lives under `rooms/<CODE>/`:

- `meta`: host uid, phase, round number, settings. Readable by anyone signed in; writable only by the host.
- `players/<uid>`: name and online flag. Each player writes only their own.
- `public`: market makers, turn order, current turn, live quotes, positions, tape, quote-window deadline, reveal. Host-only writes.
- `private/<uid>`: the player's role card (and the true value if informed) plus notices from the referee. Readable only by that player and the host.
- `host`: the true value and every role. Host only.
- `requests/orders/<uid>` and `requests/pending/<uid>`: what players are allowed to write. Each player writes their own; the host reads and clears them.

### Trust model

The host's browser is the referee: it flips the coin, deals roles, and is the only writer of fills, positions and the tape. Players can only write an order request or a pending quote under their own uid, and the referee checks turn order, pass cards, the share limit, the spread limit and quote timing before acting. Nothing public contains the true value or who is informed until the reveal. Anyone with access to the host's device could read the answer; that is an accepted trade-off for a classroom game.

A student's identity is their browser's anonymous Firebase account. Refreshing the page or coming back after a dropped connection restores their role, position and pass cards. Clearing site data or switching browsers mid-round creates a new identity; they would need to be dealt in at the next round.

## Tests

From this folder, with Node 20 or newer:

```
node --test tests/
```

Without Node installed, VS Code's bundled runtime works from Git Bash:

```
ELECTRON_RUN_AS_NODE=1 "/c/Users/<you>/AppData/Local/Programs/Microsoft VS Code/Code.exe" --test tests/engine.test.js tests/referee.test.js tests/practice.test.js tests/cengine.test.js tests/creferee.test.js
```

The tests cover the fill and P&L arithmetic, the zero-sum invariant after every write, the pending-quote freeze, tie handling, pass-card exhaustion, a full round through reveal and a second round, pause and resume, skipping, and the host reloading mid-window.

### Checking the rules in the console

The Realtime Database page has a *Rules Playground*. Useful checks, each simulated as an authenticated user with a made-up uid:

- Read `rooms/ABCD/private/<someone else's uid>` as a player: should be denied.
- Read `rooms/ABCD/host` as a player: denied.
- Write `rooms/ABCD/public/positions/<own uid>` as a player: denied.
- Write `rooms/ABCD/requests/orders/<own uid>` with `{side: "buy", qty: 1, turnNo: 1, ts: 1}` as that player: allowed.

### Multi-tab dry run

Open the page in one normal window as the host and in several private or guest windows as players (each private window gets its own anonymous identity). Two market makers and three traders are enough to play a short round with 1 or 2 laps.

## Still open

- Turn timer for traders, and what happens when it runs out.
- Whether the CSV layout should match the workbook's Log sheet exactly for the pandas exercise. The current export has one row per turn with clock time, trader, action, size, price, market maker, best bid and ask at the time, and the trader's position afterward.


## Terminology

In the interface a **round** is one pass through the trading order (one turn per trader) and a **game** is a full session from deal to reveal. The code keeps the older names: `laps` for rounds and `round` for the game counter.
