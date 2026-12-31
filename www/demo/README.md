# HerSpace interactive demo

This is a separate static entry at `/demo`. Its root opens the same experience. It uses the product's visual assets and cycle, pregnancy, date, safety and visit-question rules. The film shows the installed app and its service integrations. Browser interactions require no sign-in or provider keys. They make no API requests.

The two tracking modes are separate fictional journals. The check-in form records a symptom, activity and helpfulness. Ask Homegirl “What helped last time?” and open the dated entry. Homegirl searches this sample using local rules. The private agent and its provider calls appear in the film.

Use Visit brief to select entries and review the downloaded text. No file is sent to a clinic or a cloud account. Reset clears both examples in this tab. Only use sample information. This is a product demonstration and cannot assess anyone's health.

## Build

Use Node 24 and the existing locked project dependencies in both the repository root and www. From the project root provide the approved, web-ready H.264/AAC film, JPEG poster and corresponding UTF-8 SubRip captions. The film should have no burned-in captions. The player loads the matching English captions and supports chapter jumps.

```sh
node www/demo/build.mjs /path/to/film.mp4 /path/to/cover.jpg /path/to/film.srt
```

The build runs esbuild 0.28.2 via npm. It creates `artifacts/demo-site` with the website, fonts, licenses, assets and hosting configuration. Rebuild without arguments to keep existing media. Use a static host with video range support. Publish only the reviewed static output. Keep this origin separate from personal workspaces. The project root, app credentials, account stores and raw recordings stay out of that directory.

## Check the result

Open the page signed out in two independent browsers. Complete the exercise above, refresh, then reset one tab and confirm the second is unchanged. Start the movie, verify the English captions, seek to Fly Sprite, then press Escape. The page should still show the current example.
