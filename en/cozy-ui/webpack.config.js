const MiniCssExtractPlugin = require('mini-css-extract-plugin')
const webpack = require('webpack')

const { isUsingDevStyleguidist } = require('../scripts/build-utils')

module.exports = {
  resolve: {
    alias: {
      docs: __dirname
    },
    extensions: ['.jsx', '.js', '.mjs', '.json', '.styl', '.ts', '.tsx']
  },
  module: {
    rules: [
      {
        test: /\.mjs$/,
        include: /node_modules/,
        type: 'javascript/auto'
      },
      {
        test: /\.(js|jsx|ts|tsx)$/,
        exclude: filepath =>
          /node_modules/.test(filepath) &&
          !filepath.includes('@linagora/twake-icons') &&
          !filepath.includes('@react-spring') &&
          !filepath.includes('node_modules/rooks'),
        loader: 'babel-loader'
      },
      {
        test: /\.styl$/,
        loader: [
          // While developing on the styleguidist, we do not want the CSS
          // to be extract otherwise CSS hot reload does not work
          isUsingDevStyleguidist()
            ? 'style-loader'
            : MiniCssExtractPlugin.loader,
          {
            loader: 'css-loader',
            options: {
              modules: true,
              localIdentName: '[local]--[hash:base64:5]'
            }
          },
          {
            loader: 'stylus-loader',
            options: {
              use: [require('../stylus')()]
            }
          }
        ]
      },
      {
        test: /\.(png|gif|jpe?g|svg|pdf|woff2?)$/i,
        loader: 'url-loader'
      }
    ]
  },
  plugins: [
    isUsingDevStyleguidist() ? null : new MiniCssExtractPlugin('[name].css'),
    new webpack.DefinePlugin({
      'process.env.BUILD_ENV': JSON.stringify(process.env.BUILD_ENV)
    })
  ].filter(Boolean)
}
