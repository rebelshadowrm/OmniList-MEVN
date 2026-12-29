import {createRouter, createWebHistory} from "vue-router"
import useUser from "../composables/user"
import Home from "../views/Home.vue"
import About from "../views/About.vue"
import Profile from "../views/Profile.vue";
import Media from "../views/Media.vue"
import MediaBrowse from "../views/MediaBrowse.vue"
import Discussions from "../views/Discussions.vue"
import Discussion from "../views/Discussion.vue"
import Reviews from "../views/Reviews.vue"
import Review from "../views/Review.vue"
import Settings from "../views/Settings.vue";
import inbox from "../views/Inbox.vue";
import AdminPanel from "../views/AdminPanel.vue";
import LoginRegister from "../views/LoginRegister.vue";

const routes = [
    {path: '/character/anilist/:id', name: 'CharacterProfile', component: () => import('../views/CreditProfile.vue'), props: route => ({...route.params, provider: 'anilist', kind: 'character'})},
    {path: '/person/:provider/:id', name: 'PersonProfile', component: () => import('../views/CreditProfile.vue'), props: route => ({...route.params, kind: 'person'})},
    {path: '/character/tmdb/:mediaType/:mediaId/:id', name: 'ScreenCharacterProfile', component: () => import('../views/CreditProfile.vue'), props: route => ({...route.params, provider: 'tmdb', kind: 'character'})},
    {path: '/library', name: 'AccountLibrary', component: Profile},
    {path: '/discovery', name: 'Discovery', component: Profile},
    {path: '/discovery/games/:thread([1-9][0-9]{0,14})?', name: 'PrivateGames', component: Profile},
    {path: '/discovery/reading', name: 'PrivateReading', component: Profile},
    {path: '/discovery/review', name: 'PersonalReview', component: Profile},
    {path: '/link', name: 'CompanionLink', component: () => import('../views/CompanionLink.vue')},
    {path: '/reading/:id([a-f0-9]{24})', name: 'ReadingEdition', component: Media, props:route => ({...route.params, mediaType:'LEGACY'})},
    {path: '/works/:id([a-f0-9]{24})', name: 'SavedWork', component: Media, props:route => ({...route.params, mediaType:'LEGACY'})},
    {path: '/games', name: 'GameBrowse', component: () => import('../views/GameBrowse.vue')},
    {path: '/vn', name: 'VnBrowse', component: () => import('../views/GameBrowse.vue'), props: {classification: 'VN'}},
    {path: '/avn', name: 'AvnBrowse', redirect: {name:'VnBrowse'}},
    {path: '/games/:id', name: 'Game', component: () => import('../views/Game.vue'), props: true},
    {
        path: '/',
        name: 'Home',
        component: Home
    },
    {
        path: '/about',
        name: 'About',
        component: About
    },
    {
        path: '/profile/:username',
        name: 'Profile',
        component: Profile,
        props: true
    },
    {
        path: '/anime',
        name: 'AnimeBrowse',
        component: MediaBrowse,
        props: {mediaType: 'ANIME'},
    },
    {
        path: '/manga',
        name: 'MangaBrowse',
        component: MediaBrowse,
        props: {mediaType: 'MANGA'},
    },
    {
        path: '/movies',
        name: 'MovieBrowse',
        component: MediaBrowse,
        props: {mediaType: 'MOVIE'},
    },
    {
        path: '/books',
        name: 'BookBrowse',
        component: MediaBrowse,
        props: {mediaType: 'BOOK'},
    },
    {
        path: '/tv',
        name: 'TvBrowse',
        component: MediaBrowse,
        props: {mediaType: 'TV'},
    },
    {
        path: '/anime/:id',
        name: 'Anime',
        component: Media,
        props: route => ({
            ...route.params,
            mediaType: 'ANIME',
        }),
    },
    {
        path: '/manga/:id',
        name: 'Manga',
        component: Media,
        props: route => ({
            ...route.params,
            mediaType: 'MANGA',
        }),
    },
    {
        path: '/movies/:id',
        name: 'Movie',
        component: Media,
        props: route => ({
            ...route.params,
            mediaType: 'MOVIE',
        }),
    },
    {
        path: '/books/:id',
        name: 'Book',
        component: Media,
        props: route => ({
            ...route.params,
            mediaType: 'BOOK',
        }),
    },
    {
        path: '/tv/:id',
        name: 'Tv',
        component: Media,
        props: route => ({
            ...route.params,
            mediaType: 'TV',
        }),
    },
    {
        path: '/discussion/:id',
        name: 'Discussion',
        component: Discussion,
        props: true,
    },
    {
        path: '/discussions',
        name: 'Discussions',
        component: Discussions,
    },
    {
        path: '/reviews',
        name: 'Reviews',
        component: Reviews,
    },
    {
        path: '/review/:id',
        name: 'Review',
        component: Review,
        props: true,
    },
    {
        path: '/settings',
        name: 'Settings',
        component: Settings
    },
    {
        path: '/inbox',
        name: 'Inbox',
        component: inbox
    },
    {
        path: '/admin',
        name: 'AdminPanel',
        component: AdminPanel
    },
    {
        path: '/login',
        name: 'LoginRegister',
        component: LoginRegister
    }
]

const router = createRouter({
    history: createWebHistory(import.meta.env.BASE_URL),
    routes,
    linkExactActiveClass: "active"
})

router.beforeEach(async (to, from, next) => {
    const {getIsLoggedIn, getUser, initializeUser, setIsLoggedIn} = useUser()
    try {
        await initializeUser()
    } catch (e) {
        setIsLoggedIn(false)
    }
    const isAuthenticated = getIsLoggedIn().value
    const {user} = getUser().value
    // Legacy companion bookmarks lead to the same profile list as My List.
    if (['AccountLibrary','Discovery','PrivateGames','PrivateReading','PersonalReview'].includes(to.name)) {
        if (!isAuthenticated || !user?.userName) return next({name:'LoginRegister'})
        const medium = to.name === 'PrivateReading' ? 'manga' : to.name === 'PrivateGames' ? 'game' : undefined
        return next({name:'Profile',params:{username:user.userName},query:{section:'list',medium},replace:true})
    }
    const authUser = async (to) => {
        if (['CharacterProfile', 'PersonProfile', 'ScreenCharacterProfile'].includes(to.name)) return true
        if (['CompanionLink', 'ReadingEdition', 'SavedWork', 'Profile'].includes(to.name)) return true
        if (['GameBrowse', 'VnBrowse', 'AvnBrowse', 'Game'].includes(to.name)) return true

        // Logged in
        if(isAuthenticated) {
            if(to.name === 'Home') return true
            if(to.name === 'About') return true
            if(to.name === 'AnimeBrowse') return true
            if(to.name === 'MangaBrowse') return true
            if(to.name === 'MovieBrowse') return true
            if(to.name === 'BookBrowse') return true
            if(to.name === 'TvBrowse') return true
            if(to.name === 'Anime') return true
            if(to.name === 'Manga') return true
            if(to.name === 'Movie') return true
            if(to.name === 'Book') return true
            if(to.name === 'Tv') return true
            if(to.name === 'Discussions') return true
            if(to.name === 'Discussion') return true
            if(to.name === 'Reviews') return true
            if(to.name === 'Review') return true
            if(to.name === 'Settings') return true
            if(to.name === 'Inbox') return true

            // Admin/Mod only
            if(user?.role === 'ADMIN' || user?.role === 'MOD') {
                if(to.name === 'AdminPanel') return true
            }
        }

        // Logged out
        if(!isAuthenticated) {
            if(to.name === 'Home') return true
            if(to.name === 'About') return true
            if(to.name === 'AnimeBrowse') return true
            if(to.name === 'MangaBrowse') return true
            if(to.name === 'MovieBrowse') return true
            if(to.name === 'BookBrowse') return true
            if(to.name === 'TvBrowse') return true
            if(to.name === 'Anime') return true
            if(to.name === 'Manga') return true
            if(to.name === 'Movie') return true
            if(to.name === 'Book') return true
            if(to.name === 'Tv') return true
            if(to.name === 'Discussion') return true
            if(to.name === 'Review') return true
            if(to.name === 'LoginRegister') return true
        }
        return false
    }
    if (await authUser(to)){
        next()
    } else {
        next({name : 'Home'})
    }


})



export default router
