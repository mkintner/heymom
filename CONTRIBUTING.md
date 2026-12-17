# Help improve HeyMom.me

[Try HeyMom.me](https://heymom.me/) · [Read the setup guide](README.md#run-your-own-copy-on-hostinger) · [Meet the makers](README.md#meet-the-makers)

A good first contribution can be one clearer sentence, a keyboard fix or a better way to explain camera permissions. Keep the first call easy for someone who has never shared a screen.

## Share an idea or report a problem

[Search existing issues](https://github.com/mkintner/heymom/issues) or [open an issue](https://github.com/mkintner/heymom/issues/new). Tell us what you tried, what you expected and what happened. Include the browser and device if relevant. For a bigger change, a sketch or a short description helps everyone discuss it first.

Issues and pull requests are public. Leave out real call codes, IP addresses, names, private conversations, credentials and unedited logs. Use sample data in screenshots. Keep security vulnerabilities out of public issues.

## Make a change

1. [Fork HeyMom](https://github.com/mkintner/heymom/fork) and clone your fork with GitHub Desktop or Git. For a small wording fix you can also use the pencil icon on GitHub.
2. Create a branch for your change, for example `git switch -c clearer-mic-help`.
3. With Node.js 22.13 or newer installed, run these commands from the project folder.

```sh
node server.mjs
```

Open [localhost on port 8080](http://localhost:8080/) in two browser windows. Start a video call in one and join from the other. Stop the server with Ctrl+C.

## Test your work

Run the server and privacy checks from the project folder.

```sh
node --test test/*.test.mjs qa/privacy/api.test.mjs
```

For browser changes, install Google Chrome and run these checks too.

```sh
npm ci --prefix tests/media
node --test qa/privacy/ui.test.mjs tests/media/install.test.mjs tests/media/seasons.test.mjs
```

Check desktop and phone layouts for visible labels, readable text and keyboard access. For call changes, try joining, declining, ending the call and releasing the microphone and camera. Describe any checks you could not run.

## Send a pull request

Commit your changes and push the branch to your fork. On GitHub select **Compare &amp; pull request** and choose **mkintner/heymom** and **main** as the destination. Explain the benefit, include test results and link any related issue. Maintainers can review and discuss your changes before merging.

The [Apache 2.0 license](LICENSE) applies to code contributions. Check the [artwork and font notice](public/assets/ARTWORK-NOTICE.md) before reusing artwork. The company and product logos in the README identify the makers and remain their respective owners’ marks.

## Related guides

- **Host HeyMom yourself.** Start with the [Hostinger setup guide](README.md#run-your-own-copy-on-hostinger). The root Compose file assumes you already operate your own HTTPS proxy and call relay.
- **Add live support to a business website.** [CNERD.ai](https://cnerd.ai/) also makes [Hey! Show.Me](https://heyshow.me/). Its [public GitHub project](https://github.com/mkintner/heyshowme) includes a [guide to website and desktop integrations](https://github.com/mkintner/heyshowme/blob/main/docs/integrations.md).
