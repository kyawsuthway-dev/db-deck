# Security

DB Deck connects to your databases with your passwords, so security problems matter. Thank you for reporting one privately.

## Reporting a vulnerability

Please **don't open a public issue**. Use GitHub's private reporting instead: on the repository's **Security** tab, choose **Report a vulnerability** ([direct link](https://github.com/kyawsuthway-dev/db-deck/security/advisories/new)). Only the maintainer sees the report.

Include what you can: the DB Deck version, VS Code version and operating system, the database type, and the steps that show the problem. A minimal example (a table, a value, a connection setting) helps most. Please don't include real passwords or data.

## What counts

For example:

- A password reaching anything other than VS Code's SecretStorage, a log, an error message, a result or the connection form.
- DB Deck writing to a database without the confirmation it promises, or on a read-only connection.
- Data from a database rendered as HTML or run as script in a DB Deck panel.
- Code from a project file (`.env`, a compose file) or from a database being run.
- An SSH host key not checked, or a changed one accepted without asking.
- A network connection to anything other than the databases, SSH hosts and sign-in service you configured.

The README's [Privacy and security](README.md#privacy-and-security) section describes what DB Deck promises. Read-only connections are a guard against mistakes, not a security boundary (the README says why), so a way around them alone is a bug report rather than a vulnerability.

## What happens next

- You'll get an answer within a week.
- A confirmed problem is fixed in a release as soon as practical, and announced in its release notes once the fix is out.
- If you'd like, you're credited by name in those notes. There's no bug bounty.

## Supported versions

Only the latest release gets security fixes. Update DB Deck from the Extensions view to get them.
