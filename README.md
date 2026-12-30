# Exploding Chickens

An online card game in the style of Exploding Kittens. Play with friends from any phone or laptop, fill empty seats with bots, or mix both.

- **Classic**: the original 56-card game for 2 to 5 players.
- **Party Pack**: 2 to 10 players. Adds Targeted Attack, Alter the Future, Draw from the Bottom and Wild Chickens. The deck changes with the number of players, as in the real box.

## Run it on your computer

You need Node.js 20 or newer.

```bash
npm install
npm start
```

Open http://localhost:3000, enter a name, and click **Create a game**. Open the invite link in a second browser window to test with a "friend", or add bots.

## Run the tests

```bash
npm test
```

There are 74 tests:

- One test for each statement on the official rule sheets (Original Edition and Party Pack, 2023 printings), including exact card counts, setup, Nope, combos, and the rulebook's attack-stacking examples.
- Every card rule, including attack stacking, Nope chains, combos, and Defuse placement.
- About 2,000 full bot games, with the game state checked after every move.
- A fuzzer that throws random illegal moves at the rules engine.
- Real socket tests covering joining, reconnecting, a second tab, idle players and leaving mid-game.
- Timing tests for the Nope window: the host's chosen time, "Let it happen", and bots.

## Put it online for free (Render)

1. **Put the code on GitHub.** Create an empty repository called `exploding-chickens`, then in this folder run:

   ```bash
   git init
   git add .
   git commit -m "Exploding Chickens"
   git branch -M main
   git remote add origin https://github.com/ag-siddharth/exploding-chickens.git
   git push -u origin main
   ```

2. **Create the web service.**
   1. Sign up at https://render.com with your GitHub account.
   2. In the Render Dashboard, click **New > Web Service** and pick the `exploding-chickens` repo.
   3. Fill in these settings:

      | Setting | Value |
      | --- | --- |
      | Language | Node |
      | Build Command | `npm install` |
      | Start Command | `npm start` |
      | Instance type | Free |

   4. Click **Deploy web service**.

3. **Share the link.** When the deploy finishes, your game is live at `https://<your-service-name>.onrender.com`. Create a game and send the invite link to your friends.

To update the site later, push to GitHub. Render redeploys automatically.

### Things to know about the free plan

- The site sleeps after 15 minutes with nobody on it. The first visit after that takes about a minute to load. Open the link a minute before game night.
- Games are kept in memory. If Render restarts the service, or you push an update, games in progress end. Just start a new one.
- A free account gets 750 instance hours a month. That's enough to run one service all month.

## How the game works online

- The host creates a game and shares the invite link or the 4-letter code. The host picks the mode, the time to Nope, adds bots, and starts.
- **Nope window:** after any card is played, everyone gets time to Nope it: 5, 8 (default) or 12 seconds, picked by the host. When everyone has tapped **Let it happen**, the game moves on right away. When only bots could answer, the wait is about 1 second.
- **Learning the cards:** tap any card in your hand to see what it does and when to use it. The **Cards** button opens a guide to every card, with the ones you're holding first. Tap the discard pile to see what the last card did.
- **Dropped connection:** if someone's connection drops, the game waits 20 seconds for them to come back. After that, a bot plays their seat until they return. Refreshing the page puts you back in your seat.
- **Idle player:** if someone takes more than 90 seconds on their turn, autopilot plays for them. They tap **I'm back** to take over again.
- **Phones:** the screen stays awake during a game, and the game reconnects as soon as you switch back to the browser.
- **Solo pause:** if you're playing alone with bots and your phone goes to sleep, the game pauses until you're back.
- **Hidden cards:** the server decides everything and only sends each player their own cards. Nobody can see other hands or the deck order, even with browser dev tools.

Timings live in `DEFAULT_CONFIG` in `src/room.js` if you want to change them.

## Project layout

```text
server.js          Web server and real-time connection handling (Express + Socket.IO)
src/cards.js       Card list, deck recipes for Classic and Party Pack, game setup
src/engine.js      The rules: turns, Nope, attacks, combos, explosions, private views
src/bot.js         Bot brains (also used for autopilot)
src/room.js        Lobby, players, timers, bots, reconnects
public/            The web page (plain HTML, CSS and JavaScript, no build step)
test/              Automated tests
```

Fonts: Alfa Slab One and Rubik, both under the SIL Open Font License (licenses in `public/fonts`).
