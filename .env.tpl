# Committed on purpose. Holds 1Password references, never values.
# Run with: op run --env-file=.env.tpl -- uv run helpdesk-agent ...
ANTHROPIC_API_KEY=op://nerd shit/HelpDeskAgent/credential
# W4 live run only (npm --prefix web run eval:w4; Skylar). The W4-A wiki-grant key and the
# wiki's read-only key. Created by Skylar (savory-wiki docs/w4-runbook.md).
WIKI_GRANT_SIGNING_KEY=op://nerd shit/helpdesk-wiki-grant/credential
WIKI_READONLY_TOKEN=op://nerd shit/savory-wiki/readonly_token
