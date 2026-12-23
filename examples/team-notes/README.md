# Team notes

A notes page where every team has its own Postgres database, using [pg-fanout](../../README.md) and
[Drizzle](https://orm.drizzle.team). Opening `/acme` creates a database for `acme`; `/globex` gets another.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Hexay/pg-fanout/tree/master/examples/team-notes)

## Run it locally

```sh
npm install
npm run dev
```

## Before you share it

There is no login: anyone with the address can read and change any team's notes. Each new team also costs about 2,000
row writes of the Free plan's 100,000 a day, so a public copy can use up your quota.
