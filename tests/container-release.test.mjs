import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import test from "node:test";

const [deploy, installer, launcher, quality] = await Promise.all(
  [
    ".github/workflows/deploy.yml",
    "scripts/deploy/install-release.sh",
    "scripts/deploy/run-web-release",
    ".github/workflows/quality.yml",
  ].map((file) => readFile(file, "utf8")),
);

test("main pushes build a container and verify release health without manual dispatch", () => {
  assert.match(deploy, /push:\s*branches: \[main\]/);
  assert.match(deploy, /Build and package production container\s+env:\s+RELEASE_CONTAINER: "1"/);
  assert.ok(
    deploy.indexOf("Build and package production container") <
      deploy.indexOf("Upload and activate release"),
  );
  assert.match(quality, /bash scripts\/deploy\/check-container-release\.sh "\$GITHUB_SHA"/);
});

test("verify the loaded image before migrations and migrate before the current-release switch", () => {
  const image = installer.indexOf("docker load --input");
  const migrate = installer.indexOf("node_modules/@prisma/prisma7/build/prisma7.js migrate deploy");
  const switchRelease = installer.indexOf('ln -sfn "$release" "$app_root/current"');
  assert.ok(image >= 0 && image < migrate && migrate < switchRelease);
  assert.ok(installer.indexOf("sha256sum --check --status") < image);
  assert.match(installer, /container_image=\$\(docker image inspect --format '\{\{\.Id\}\}'/);
  assert.match(installer, /> "\$release\/CONTAINER_IMAGE_ID"/);
  assert.match(
    installer,
    /--security-opt=no-new-privileges --env DATABASE_URL "\$container_image"/,
  );
  assert.match(
    launcher,
    /docker run --rm --name loudweekend-web --init --pull=never --network host --user 33:33/,
  );
  assert.match(launcher, /--cap-drop=ALL --security-opt=no-new-privileges/);
  assert.match(launcher, /setpriv --reuid=www-data/);
  assert.match(installer, /protected_env_dir="\$app_root\/deploy-env"/);
  assert.match(installer, /EnvironmentFile=\$staged_env/);
  assert.match(installer, /"\$old_release" != "\$previous"/);
  assert.match(installer, /docker image rm "\$old_image"/);
  assert.doesNotMatch(launcher, /\/var\/run\/docker\.sock|--privileged|--env-file/);
});
