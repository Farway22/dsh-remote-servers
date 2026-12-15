# dsh-remote-servers

Remote server management for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Adds a left-sidebar **Remote servers** workbench with a real interactive SSH
terminal and an SFTP file browser, plus model-facing tools that let the Harness
agent operate the same saved servers. Servers are added with the **+ 添加服务器**
button; credentials live in the Harness credential store and host keys are pinned
on first connection.

## What you get

- **Panel** (`远程服务器`): session tab strip, server rail, interactive PTY
  terminal with replay, and a docked SFTP file manager (browse, upload, download,
  new folder, rename, delete).
- **Agent tools**: `server_list`, `server_test`, `server_exec`, `server_files`,
  `server_add`, `server_remove`. Shell commands run over SSH and return exit code,
  stdout, and stderr.
- **Composer server picker** (`服务器`, next to the database picker): pins the
  server the agent tools default to for the current Session.

## Install

Requires DeepSeek Harness 0.3.0-rc.2 or newer.

This is a local compatibility fork of `dsh-remote-servers@1.0.0`. DSH 0.3
removed `ctx.connection.requestRejection`; this fork relies on the WebServer's
default authenticated route admission (`auth: 'required'`) instead, and declares
`engines.dsh` so future DSH upgrades can check compatibility. Install this
directory from the Harness **Plugins** page, or install it with the
`plugin_manager` tool and the absolute package directory as `install_bundle`'s
target. The plugin row is enabled for the whole profile and the sidebar entry
appears (refresh the Web page once if needed).

To install this fork from GitHub, add the compatibility branch:

```sh
dsh plugin --profile desktop add "github:Farway22/dsh-remote-servers#compat/dsh-0.3"
```

Use `--profile web` for a Web profile. Once the compatibility pull request is
merged, the default branch can be installed as
`github:Farway22/dsh-remote-servers`.

## Use

1. Open **远程服务器** in the left sidebar.
2. Click **+ 添加服务器** and fill in host, port, user, and either a password or a
   private key (path on the Harness host, or pasted key text, optionally with a
   passphrase).
3. Click a server in the rail to open an interactive terminal; use the file
   panel on the right to browse the remote home directory.
4. In the composer, pick a server with the **服务器** control; then simply ask the
   agent, for example: "看一下磁盘占用" or "重启 nginx".

## Security

- Passwords, private keys, and passphrases are stored as Harness credential
  records (`remote-servers/<server id>`), never in the plugin's JSON state or in
  chat.
- The SSH host key is pinned on first successful connection; a changed key is
  rejected with an explicit error instead of being accepted silently.
- Command output is bounded (64 KiB per stream) and commands are interrupted at
  the configured timeout (30 s default, 600 s maximum).
- File transfers through the page are capped at 2 MiB download and 8 MiB upload;
  agent file tools are capped at 64 KiB of text.

## Configuration

The plugin needs no configuration rows. Saved servers are kept in
`$DSH_HOME/plugin-data/dsh-remote-servers/servers.json`; secrets are in the
Harness credential store.

## Uninstall

Remove the bundle from the Harness **Plugins** page (or `plugin_manager`
`remove_bundle`). Uninstalling does not delete saved server records or credentials;
remove them from the panel first if you want them gone.

## License

MIT
