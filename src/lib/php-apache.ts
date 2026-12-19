// PHP sites the way their authors run them: Apache with .htaccess honoured (rewrites, and the deny rules that keep
// .env, .sql dumps and config folders off the web), plus pdo_mysql, mysqli and gd. PHP's built-in server ignores
// .htaccess, so a site that relies on it would serve its secrets. One image per machine (built once, cached), and the
// project's folder is mounted rather than copied, so files the site writes (uploads, logs) survive redeploys.

const IMAGE = "hosting-php-apache:8.4";

const DOCKERFILE = [
  "FROM php:8.4-apache",
  "RUN apt-get update && apt-get install -y --no-install-recommends libpng-dev libjpeg62-turbo-dev libwebp-dev libfreetype6-dev && docker-php-ext-configure gd --with-jpeg --with-webp --with-freetype && docker-php-ext-install -j4 pdo_mysql mysqli gd && rm -rf /var/lib/apt/lists/*",
  "RUN a2enmod rewrite headers expires deflate && sed -i 's/AllowOverride None/AllowOverride All/g' /etc/apache2/apache2.conf",
  // the port comes from the PORT variable; runs as the machine's user (host network, files stay writable)
  "RUN sed -i 's/^Listen 80$/Listen ${PORT}/' /etc/apache2/ports.conf && sed -i 's/<VirtualHost \\*:80>/<VirtualHost *:${PORT}>/' /etc/apache2/sites-available/000-default.conf && printf 'ServerName localhost\\nServerTokens Prod\\nServerSignature Off\\n' >> /etc/apache2/apache2.conf && chmod -R 777 /var/run/apache2 /var/lock/apache2 /var/log/apache2",
].join("\n");

/** Install, build and start commands for a PHP site served by Apache in Docker. */
export function phpApacheSetup(): { install: string; build: string; start: string } {
  const b64 = Buffer.from(DOCKERFILE).toString("base64");
  return {
    install: "",
    build: `docker image inspect ${IMAGE} >/dev/null 2>&1 || (d=$(mktemp -d) && echo ${b64} | base64 -d > "$d/Dockerfile" && docker build -t ${IMAGE} "$d"; s=$?; rm -rf "$d"; exit $s)`,
    // every setting in the project's env file is passed through by name (values never land in the command line)
    start: `n=$(basename "$PWD"); docker rm -f "$n-$PORT" >/dev/null 2>&1; exec docker run --rm --name "$n-$PORT" --network host --user "$(id -u):$(id -g)" -e PORT $(sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/-e \\1/p' "$HOME/.hosting/projects/$n.env" 2>/dev/null) -v "$PWD":/var/www/html ${IMAGE}`,
  };
}
