# Public demo

One container that runs the whole demo on a free host with 512 MB of memory.

- **What is inside:** PostgreSQL, Redis, the API, one worker and the web app behind nginx. The image build loads 600 generated rows and analyses the newest 500 conversations, so the container starts with finished results.
- **Model:** **No language model runs.** The mock provider's keyword rules play the part of the model. The generator plants a trend in the data on purpose.
- **Data:** synthetic. Nothing is stored; every restart begins with the same data.
- **Switched off:** Uploads, deletions, limits, feedback and rejecting an action. The administrator is not offered as a demo user, approval notes are dropped, and earlier visitors' questions are not listed. One new analysis run can start every 30 seconds. Demo sign-in needs `NODE_ENV=development`: the API refuses to start with it in production mode, and that check is unchanged. nginx refuses these requests before they reach the API, and limits how often a visitor can call it.

```bash
docker build -f infra/demo/Dockerfile -t cie-demo .
docker run --rm -p 8080:8080 --memory 512m --cpus 0.1 cie-demo      # http://localhost:8080
node infra/demo/smoke.mjs http://localhost:8080
```

`/version.json` shows the commit that is running.

## Deploy

`render.yaml` describes the service. In the Render dashboard, choose **New > Blueprint**, select this repository and
apply. The free plan sleeps after 15 minutes without visitors, and the next visit then takes a minute or two to load.
After a deploy, run the **demo** workflow on GitHub with the public address to check it from outside.
