# Dunk Dynasty server, V2.2

The small server behind the online lobbies of Dunk Dynasty. It keeps the list of open lobbies, hands out join codes and passes
packets between the players. Every username belongs to one player, every player has an id that only you can see, and
you can give players things from the shop by their username.

New in V2.2: all the new mascots, ball skins and green effects are in the list, and The Grim Reaper, which only one player can have at a time.
Silver Flamingo is gone.

Games up to V1.8 still work with it. They can't use a name that belongs to somebody.

## Update the server you already have

1. Unzip this file on your computer.
2. Open your server's repository on GitHub and press **Add file**, then **Upload files**.
3. Drag everything from the folder in there: `server.js`, `players.js`, `admin.js`, `goods.json`, `package.json`, `package-lock.json` and
   `README.md`. They belong at the top of the repository, next to each other, not inside a folder. Press **Commit changes**.
4. Render sees that and starts the new version by itself. Wait until the service says **Live**.

The address stays the same. Until the next part is done it works, but it forgets names and gifts whenever it goes to sleep.

## Make it remember names, and open your page

A free server on Render loses its files when it sleeps. So it keeps the list of players in a private repository of yours on GitHub.

**1. A private repository for the list**

1. On GitHub press **+**, then **New repository**.
2. Name it for example `dunk-dynasty-players`.
3. Choose **Private**. This matters: the ids are in it, and the server refuses a public one.
4. Turn on **Add a README**, then press **Create repository**.

**2. A token that may write to that one repository, and to nothing else**

1. On GitHub: your picture, **Settings**, at the bottom left **Developer settings**, **Personal access tokens**, **Fine-grained tokens**, **Generate new token**.
2. Give it a name, and pick how long it lasts. When it runs out you make a new one and change it on Render. Your page tells you.
3. **Repository access**: Only select repositories, and pick `dunk-dynasty-players`.
4. **Permissions**: under the ones for repositories, set **Contents** to **Read and write**. Leave the rest.
5. Press **Generate token** and copy it. GitHub shows it only once.

**3. Three settings on Render**

Open your service, then **Environment**, and add these three:

| Key | Value |
| --- | --- |
| `ADMIN_KEY` | a password you make up, at least 12 letters and numbers. It opens your page |
| `PLAYERS_REPO` | your GitHub name, a slash and the repository, like `yourname/dunk-dynasty-players` |
| `GITHUB_TOKEN` | the token you copied |

Save and let it deploy. Keep the password and the token to yourself: they belong on Render only, not in a repository, not in the game, and not in a chat.

## Your page

Open `https://your-service.onrender.com/admin`, with the address of your own service in front, and sign in with the `ADMIN_KEY`.

- The list shows every player with their id. Nobody else ever sees an id, not even the player.
- **Give something**: type a username, pick a thing, press Give. Silver Gator is near the top under "Testers only". You can
  give anything else from the shop as well.
- **The Grim Reaper** is the first in the list, under "Owner only". Type your own username and press Give. Only one player can have it: when you
  give it to somebody else, it moves to them.
- The player has it at once when they are online, and otherwise the next time their game reaches the server. They put it on under Player, Accessories.
- The small x beside a gift takes it back.
- **More**, **Let a new device take this name**: for somebody with a new headset, or who deleted the game. Whoever types that name next, within a day, gets it
  with all your gifts.
- **More**, **Remove the player and free the name**: the name is free for anybody again.

If something is wrong with the settings, a red box on that page says what.

## How names work

- A name belongs to the first device that asks for it with V1.9 or newer. The game proves it with a secret that it keeps to itself. Here only a print of that secret is stored.
- Names that look the same count as the same: big and small letters, spaces, dots and dashes make no difference, and `0` is like `O`, `1` like `l` and `i`.
- Coins and things somebody bought stay on their own device. Only your gifts are on the server.

## Setting up a server from nothing

| Setting on Render | Value |
| --- | --- |
| Type | Web Service |
| Language | Node |
| Region | the one between the players: Ohio for the United States from coast to coast |
| Build Command | `npm install` |
| Start Command | `npm start` |
| Compute (the plan) | Free |
| Health Check Path (optional, under Advanced) | `/health` |

Open the address of the service in a browser. When it is awake it shows a line that starts with `{"game":"crosstown-hoops"`.
Then paste that address into Unity: Dunk Dynasty > Online server.

## Good to know

- A free service goes to sleep after 15 minutes without players and takes about a minute to wake up. The game waits and says so.
- Limits against strangers stand at the top of `server.js`, in `MAX`.
- Every push to the repository of the server starts it again and closes the open lobbies.
- No names, ids, addresses or codes are written to the logs.
