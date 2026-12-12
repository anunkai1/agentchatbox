# Live poker watcher

In a Pi chat on Server2, select a fast authenticated model and run `/pokerwatch start`. It follows Server4's existing Ignition HUD while the chat is open, posting the recommended action (with any bet or raise-to size shown in big blinds, e.g. `RAISE TO 7 BB`). The local poker model gives the action and size alone; other models also add a short reason. `/pokerwatch status` shows whether the feed is active; `/pokerwatch stop` stops it. It also stops if Pi closes or reloads, the SSH connection drops, or 2 hours elapse. It never restarts itself.

The watcher uses one SSH connection (`server4`) and only a loopback GET of the hand logger's `/live`. It does not read Firefox directly, change the add-on, or click or bet. It asks the selected model once per fresh decision, with a compact snapshot including your cards but no player names or login details. The model's provider receives those snapshots, and advice stays in this private chat. The watcher drops advice that takes too long or is overtaken by your next action. It can miss quick decisions: never wait on the chat clock. It is meant to be used during live play — you play the hands, it only advises.

The package is installed on Server2 by `deploy-agentchatbox`; no AgentChatBox frontend or HTTP endpoint is needed.
