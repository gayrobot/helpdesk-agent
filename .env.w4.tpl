# Committed on purpose. Holds 1Password references, never values.
# W4 live run only, Skylar's (savory-wiki docs/w4-runbook.md):
#   op run --env-file=.env.w4.tpl -- npm --prefix web run eval:w4
# The model key, the W4-A wiki-grant key and the wiki's read-only key.
ANTHROPIC_API_KEY=op://nerd shit/HelpDeskAgent/credential
WIKI_GRANT_SIGNING_KEY=op://nerd shit/helpdesk-wiki-grant/credential
WIKI_READONLY_TOKEN=op://nerd shit/savory-wiki/readonly_token
