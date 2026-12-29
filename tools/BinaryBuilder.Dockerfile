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

RUN (ldd build/Release/file_lock.node || true)

CMD ["sh"]
