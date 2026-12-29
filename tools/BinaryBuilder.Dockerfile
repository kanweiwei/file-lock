ARG NODE_VERSION=20
ARG VARIANT=bookworm

FROM node:$NODE_VERSION-$VARIANT

ARG VARIANT

RUN if [ "$VARIANT" = "alpine" ] ; then apk add build-base python3 --update-cache ; fi

WORKDIR /usr/src/build

COPY . .
RUN npm install --ignore-scripts

RUN npx node-gyp configure
RUN npx node-gyp build

RUN node --test test/index.test.js

RUN TRIPLE=$(node -p "(() => { const p = process.platform; const libc = p !== 'linux' ? 'unknown' : (process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl'); return ['napi-v6', p, libc, process.arch].join('-') })()") \
    && mkdir -p "lib/binding/$TRIPLE" \
    && cp build/Release/file_lock.node "lib/binding/$TRIPLE/file_lock.node" \
    && ls -l "lib/binding/$TRIPLE"

RUN (ldd build/Release/file_lock.node || true)

CMD ["sh"]
